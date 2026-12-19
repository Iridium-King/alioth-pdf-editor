import base64
import json
import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "js"))
import pdf_translation as kernel


class ReconstructionTests(unittest.TestCase):
    def setUp(self):
        kernel._fit_cache.clear()
        self.addCleanup(kernel._fit_cache.clear)
        self.items = []
        with fitz.open() as pdf:
            for n in range(3):
                page = pdf.new_page()
                page.insert_text((40, 50), f"Source label {n}.")
                page.insert_text((40, 90), "Protected")
                span = page.get_text("dict")["blocks"][0]["lines"][0]["spans"][0]
                x0, top, x1, bottom = span["bbox"]
                self.items.append(dict(id=f"native:test:{n}:0", pageIndex=n, sourceText=span["text"],
                    translatedText=f"Label {n}.", origin=span["origin"], fontKey="helv", fontSize=11,
                    color=[0, 0, 0], fitMode="adaptive",
                    rect=dict(x0=x0, x1=x1, y0=page.rect.height-bottom, y1=page.rect.height-top)))
            self.pdf = pdf.tobytes()

    def process(self, items, check=True, fonts=None):
        result = kernel.reconstruct_translated_occurrences(self.pdf, json.dumps(items), json.dumps(fonts or {}), check)
        return json.loads(result) if check else result

    def test_cached_fit_skips_probes_but_writes_only_selected_text(self):
        self.assertTrue(all(c["status"] == "READY" for c in self.process(self.items)))
        with patch.object(kernel, "_translation_write", wraps=kernel._translation_write) as write:
            result = self.process(self.items[1:], False)
            self.assertEqual(write.call_count, 2)
        with fitz.open(stream=result, filetype="pdf") as doc:
            self.assertEqual([p.get_text().split() for p in doc],
                             [["Source", "label", "0.", "Protected"], ["Protected", "Label", "1."],
                              ["Protected", "Label", "2."]])
        self.assertNotIn("Source label", repr(kernel._fit_cache))
        self.assertNotIn("Label 1.", repr(kernel._fit_cache))

    def test_changed_inputs_and_expiration_recalculate_geometry(self):
        item = self.items[0]
        fonts = {"custom": base64.b64encode(fitz.Font("helv").buffer).decode()}
        with patch.object(kernel, "_translation_layout", wraps=kernel._translation_layout) as layout:
            self.process([item])
            self.process([item])
            self.assertEqual(layout.call_count, 1)
            item["translatedText"] = "New"
            self.process([item])
            item["fontKey"] = "custom"
            self.process([item], fonts=fonts)
            fonts["custom"] = base64.b64encode(fitz.Font("tiro").buffer).decode()
            self.process([item], fonts=fonts)
            self.pdf += b"\n"
            self.process([item], fonts=fonts)
            kernel._fit_cache["expires"] = 0
            self.process([item], fonts=fonts)
            self.assertEqual(layout.call_count, 6)

    def test_rejected_fragment_rechecks_only_its_page(self):
        invalid = dict(self.items[0], id="native:test:0:1", sourceText="Mismatch")
        with patch.object(kernel, "_translation_plan", wraps=kernel._translation_plan) as plan:
            checks = self.process(self.items + [invalid])
        self.assertEqual(checks[-1]["code"], "TRANSLATION_SOURCE_TEXT_MISMATCH")
        self.assertEqual([call.args[1]["pageIndex"] for call in plan.call_args_list], [0, 1, 2, 0, 0])

    def test_corrupted_writes_reject_all_affected_pages_even_on_cache_hit(self):
        self.process(self.items)
        write = kernel._translation_write
        def skip(page, *args):
            return 0 if page.number in (0, 2) else write(page, *args)
        with patch.object(kernel, "_translation_write", skip), patch.object(kernel, "_translation_apply_diagnostic"):
            with self.assertRaises(kernel.TranslationVerificationError) as failure:
                self.process(self.items, False)
        self.assertEqual(failure.exception.stage, "write_verify")
        self.assertEqual(failure.exception.occurrence_ids, ["native:test:0:0", "native:test:2:0"])

    def test_links_keep_targets_and_hitboxes_alongside_widgets_and_notes(self):
        with fitz.open(stream=self.pdf, filetype="pdf") as doc:
            page = doc[0]
            page.insert_link({"kind": fitz.LINK_GOTO, "page": 2, "to": fitz.Point(20, 40),
                              "from": fitz.Rect(38, 36, 71, 55)})
            page.add_text_annot((250, 200), "Keep note")
            widget = fitz.Widget()
            widget.field_type = fitz.PDF_WIDGET_TYPE_TEXT
            widget.field_name, widget.field_value = "entry", "Keep value"
            widget.rect = fitz.Rect(40, 140, 200, 170)
            page.add_widget(widget)
            page.insert_link({"kind": fitz.LINK_URI, "uri": "https://example.invalid/a#b",
                              "from": fitz.Rect(72, 36, 125, 55)})
            array = doc.get_new_xref()
            doc.update_object(array, doc.xref_get_key(page.xref, "Annots")[1])
            doc.xref_set_key(page.xref, "Annots", f"{array} 0 R")
            self.pdf = doc.tobytes()
        result = self.process(self.items[:1], False)
        with fitz.open(stream=result, filetype="pdf") as doc:
            page = doc[0]
            first, second = page.get_links()
            self.assertEqual((first["page"], first["to"], first["from"]),
                             (2, fitz.Point(20, 40), fitz.Rect(38, 36, 71, 55)))
            self.assertEqual((second["uri"], second["from"]),
                             ("https://example.invalid/a#b", fitz.Rect(72, 36, 125, 55)))
            self.assertEqual([a.info["content"] for a in page.annots()], ["Keep note"])
            self.assertEqual([w.field_value for w in page.widgets()], ["Keep value"])
            self.assertIn("Label 0.", page.get_text())

    def test_direct_link_and_named_destination_survive_save(self):
        with fitz.open(stream=self.pdf, filetype="pdf") as doc:
            doc.xref_set_key(doc.pdf_catalog(), "Dests", f"<< /chapter [{doc[1].xref} 0 R /Fit] >>")
            doc.xref_set_key(doc[0].xref, "Annots",
                             "[<< /Type /Annot /Subtype /Link /Rect [38 787 125 806] /Dest /chapter >>]")
            self.pdf = doc.tobytes()
        result = self.process(self.items[:1], False)
        with fitz.open(stream=result, filetype="pdf") as doc:
            self.assertIn("/Dest/chapter", doc.xref_get_key(doc[0].xref, "Annots")[1].replace(" ", ""))
            self.assertEqual(len(doc[0].get_links()), 1)

    def test_identical_pages_remain_distinct_destinations(self):
        with fitz.open(stream=self.pdf, filetype="pdf") as doc:
            doc.fullcopy_page(1)
            doc[0].insert_link({"kind": fitz.LINK_GOTO, "page": 3, "from": fitz.Rect(38, 36, 125, 55)})
            self.pdf = doc.tobytes()
        for item in (self.items[0], self.items[2]):
            result = self.process([item], False)
            with fitz.open(stream=result, filetype="pdf") as doc:
                self.assertEqual(doc[0].get_links()[0]["page"], 3)

    def test_lost_link_prevents_publishing_the_affected_page(self):
        with fitz.open(stream=self.pdf, filetype="pdf") as doc:
            doc[0].insert_link({"kind": fitz.LINK_GOTO, "page": 1, "from": fitz.Rect(38, 36, 125, 55)})
            self.pdf = doc.tobytes()
        with patch.object(kernel, "_translation_keep_links", return_value=nullcontext()), \
                patch.object(kernel, "_translation_apply_diagnostic"):
            with self.assertRaises(kernel.TranslationVerificationError) as failure:
                self.process(self.items, False)
        self.assertEqual(failure.exception.stage, "reopen_verify")
        self.assertEqual(failure.exception.occurrence_ids, ["native:test:0:0"])


if __name__ == "__main__":
    unittest.main()
