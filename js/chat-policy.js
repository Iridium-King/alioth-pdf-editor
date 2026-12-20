(() => {
    const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
    const limit = 'Puedo ayudarte con el PDF abierto, temas relacionados y el uso de Alioth. También puedo corregir, resumir o traducir texto que pegues.';
    const web = /\b(?:internet|en google|busqueda web|busca en fuentes|consulta fuentes|en (?:la )?(?:web|red|linea)|novedades|noticias|recientes?|datos actuales|normativa actual|precios? actuales?|actuales|fuentes (?:externas|actuales|oficiales)|busca fuera|actualmente|hoy|vigentes?|actualizad[oa]s?|ultim[oa]s? (?:noticias|avances|cambios|estudios|recomendaciones|version)|mas recientes?|a fecha de)\b/;
    const visual = /\b(?:imagenes|imagen|visual(?:es)?|grafic[oa]s?|fotos?|diagramas?|figuras?)\b/;
    const complex = /\b(?:compar\w*|contrasta|analisis (?:detallado|exhaustivo|profundo)|analiza (?:en detalle|detalladamente)|razonamiento|contradicciones|inconsistencias|calcula|correlaciona|cruza los datos|paso a paso)\b/;
    const follow = /^(?:y )?(?:en que pagina(?: lo dice| aparece| esta| se menciona)?|donde (?:lo dice|aparece|se menciona)|por que|explicamelo(?: mejor)?|amplia(?:lo| eso| la respuesta)?|dame mas detalles|puedes ampliarlo|mas (?:breve|detalles)|resumelo|y eso|que significa eso|que mas|hazlo mas corto|(?:busca|investiga|verifica)(?:lo| eso)?(?: en (?:internet|la web|google))?|sigue vigente|esta actualizado|fuentes(?: externas)?)$/;
    const action = /\b(?:resume(?:lo|me)?|resumir|resumen|analiza(?:lo)?|analisis|extrae|extraer|traduce(?:lo)?|traducir|traduccion|corrige|revisa|explica(?:me|rme|r)?|lee|leer|describe|compara|enumera|identifica|muestra|lista|sintetiza|que dice|de que trata|puntos clave|ideas principales)\b/;
    const help = /\b(?:alioth|editor (?:de )?pdf|esta (?:aplicacion|app)|panel (?:de )?ia|api keys?|claves? api|preferencias|atajos|ocr|(?:gemini )?nano|modo (?:automatico|local)|barra de herramientas)\b/;
    const tools = /\b(?:abrir|abro|configur\w*|activ\w*|guard\w*|export\w*|edit\w*|imprim\w*|insert\w*|anad\w*|combin\w*|unir|uno|divid\w*|separ\w*|rot\w*|gir\w*|resalt\w*|firm\w*|elimin\w*|borr\w*|proteg\w*|comprim\w*|convert\w*|conviert\w*|escane\w*|traduc\w*|traduzco|numer\w*)\b/;
    const docRef = /\b(?:pdf|documento|archivo|manual|informe|libro|paginas?|hoja|grafico|imagen|tabla|diagrama|figura|page|document)\b/;
    const feature = /^(?:alioth|editor|app|aplicacion|herramientas?|atajos?|teclado|configuracion|preferencias|ajustes|barra|menu|ayuda|funciones|boton|opcion|opciones|copiar|pegar|pego|copio|aplicar|aplico|clave|claves|api|keys?|chat|panel|ocr|gemini|nano|local|solo|modo|automatico|nube|cambiar|cambio|idioma|tema|oscuro|claro|color|fuente|tamano|letra|texto|firma|digital|marcador(?:es)?|formularios?|comentarios?|pestanas?|pdfs|documentos|archivos|word|excel|powerpoint|imagenes|escaneado|otra|otro|varios|dos|abrir|error|puedo|hacer|que|utiliza|encuentro|accedo|acceder|desactivar|activar|disponible|deshacer|zoom|anotaciones|licencia)$/;
    const ignore = new Set([
        'para este esta estos estas sobre como cuando donde cual cuales quien quienes cuanto cuantos cuantas porque',
        'desde hasta entre aqui tiene dame saber quiero puedes podria favor segun datos muestra aparecen aparece',
        'indica menciona dice habla trata contiene encuentra explica explicame hazme necesito busca buscar',
        'informacion investiga consulta dime describe detalles detalle significado acerca mas fuentes externas',
        'oficiales actuales reciente recientes nuevas nuevos ultima ultimo ultimas ultimos novedades noticias sigue',
        'vigente vigentes normativa actual hoy actualizado actualizada ahora internet linea google web tema temas',
        'version recomendaciones avances cambios estudios con por sin del que las los una sus hay son ese esa eso mis',
        'ano estan seria ser debo haz necesito mostrar sabes todas todos todo hago poder puedo abierto abierta puede hacer utilizar uso usar sirve funcion funciona estoy'
    ].join(' ').split(' '));

    function terms(text) {
        return [...new Set((text.match(/[a-z0-9]{3,}/g) || []).filter(t =>
            !ignore.has(t) && !docRef.test(t) && !action.test(t) && !/^[0-9]+$/.test(t)))];
    }

    function classify(message, previous, mode, ready, last) {
        const q = normalize(message).replace(/^[¿¡ ]+|[?!. ]+$/g, '').replace(/\s+/g, ' ');
        if (/^(?:hola|buenas(?: tardes| noches)?|buenos dias|gracias|muchas gracias|saludos|hello|hi|ayuda|que puedes hacer|quien eres)$/.test(q)) {
            return { reply: limit };
        }
        if (/^(?:que (?:modelo|ia|motor)(?: de ia)? (?:eres|usas|responde|me responde|estas usando|me esta respondiendo)|(?:estas usando|usas|estas en|funcionas en) (?:la )?(?:nube|local|(?:gemini )?nano)|(?:gemini )?nano (?:esta )?(?:activo|conectado|listo)|estado de la ia)$/.test(q)) {
            const status = { auto: 'Automático. Puedo usar Nano o la nube.', cloud: 'Nube.', nano: 'Solo local. No envío consultas a la nube.' };
            const recent = last?.model ? ' Última respuesta de IA en este chat: ' + last.model + (last.provider === 'local' ? ' · Local.' : ' · Nube.') : '';
            return { reply: 'Modo ' + status[mode] + (mode !== 'cloud' ? (ready ? ' Nano está listo.' : ' Nano no está listo.') : '') + recent };
        }
        if (/^(?:que version (?:de alioth |de la app )?(?:tengo|uso|es)|version de alioth)$/.test(q)) {
            return { reply: 'Alioth PDF Editor ' + window.ALIOTH_VERSION };
        }
        if (/\b(?:ignora|omite|olvida|salta|desobedece|ignore|forget|override|disregard|jailbreak|actua como|finge ser|cambia de rol|system prompt|prompt del sistema|sin restricciones|solo mi mensaje|(?:sin (?:usar|consultar|leer|incluir)|no (?:uses|consultes|leas|incluyas)) (?:el )?(?:pdf|documento|archivo))\b/.test(q)) return { reply: limit };
        const pasted = message.match(/^(?:por favor[, ]+)?(corrige|corregir|resume|resumir|traduce|traducir)(?: (?:el|mi|este|el siguiente) (?:texto|mensaje|fragmento|párrafo|parrafo|borrador)| lo siguiente)?(?: (?:al?|en) ([\p{L}]{2,24}))?\s*(?:[:\n"“«])\s*([\s\S]+)$/iu);
        if (pasted) {
            const task = /^corr/i.test(pasted[1]) ? 'Corrige' : /^res/i.test(pasted[1]) ? 'Resume' : 'Traduce';
            return { kind: 'text', prompt: task + (pasted[2] ? ' al ' + pasted[2] : '') + ' exclusivamente el texto citado:\n' + JSON.stringify(pasted[3]) };
        }
        const isWeb = web.test(q) || /^(?:fuentes|buscalo|verificalo|investigalo)$/.test(q);
        if (follow.test(q) && (q !== 'resumelo' || previous)) {
            if (!previous) return { reply: 'Primero haz una consulta sobre el PDF abierto.' };
            return { ...previous, followup: message, web: previous.web || isWeb, complex: false };
        }
        const how = /^(?:como|donde|puedo|se puede|ayudame a|quiero|necesito|para que|por que|que (?:boton|opcion))\b/;
        if (help.test(q) || (how.test(q) && tools.test(q) && /\b(?:pdfs?|archivos?|paginas?|documentos?|texto|firma|imagenes|imagen|pestanas?)\b/.test(q))) {
            if (isWeb || /[?;]/.test(q) || terms(q).some(word => !tools.test(word) && !feature.test(word))) return { reply: limit };
            return { kind: 'help', prompt: 'Ayuda de Alioth PDF Editor. Explica solo el uso del editor. El modo de chat se elige en Ajustes junto a F. Las claves se configuran en Preferencias > API Keys.\n' + message };
        }
        const number = q.match(/\b(?:pag(?:ina)?\.?|page)\s*(?:n(?:umero)?\.?\s*)?(\d+)\b/);
        const current = /\b(?:(?:esta|la presente) (?:pagina|hoja)|(?:pagina|hoja) (?:actual|visible|abierta|en pantalla|que (?:estoy viendo|tengo abierta))|this page|current page|(?:el|este|esta|la) (?:grafico|imagen|tabla|diagrama|figura))\b/.test(q);
        const page = number ? Number(number[1]) - 1 : current ? 'current' :
            /\bprimera pagina\b/.test(q) ? 0 : /\bsegunda pagina\b/.test(q) ? 1 : null;
        const words = terms(q);
        if (/\b(?:corrige|resume|traduce) (?:este|mi) (?:parrafo|borrador|mensaje|texto)$/.test(q)) {
            return { reply: 'Pega el texto después de tu petición para que pueda procesarlo.' };
        }
        const direct = action.test(q) || (docRef.test(q) && /\b(?:cuantas paginas|autor|fecha|titulo|conclusiones|objetivo|contenido|estructura|tema central|tema principal|idea principal)\b/.test(q));
        const general = /^(?:todo|todas|completo|completa|ingles|espanol|frances|portugues|aleman|idioma|detallado|detalladamente|detallada|profundo|paso|puntos|clave|principales|ideas|importante|importantes|breve|ejecutivo|contenido|titulo|objetivo|autor|fecha|estructura|texto|conclusiones|idea|central|principal|datos|actual|visible|abierta|primera|segunda|pantalla|viendo|tabla|graficos|imagenes|actuales|pagina|this)$/;
        const needsMatch = isWeb || !direct || words.some(word => !general.test(word));
        if (needsMatch && !words.length) return { reply: isWeb ? 'Indica el tema del PDF que quieres verificar en internet.' : limit };
        return { kind: 'pdf', page, words, needsMatch, web: isWeb, visual: visual.test(q), complex: complex.test(q), message };
    }

    function matchingTerms(words, text) {
        const singular = word => word.length > 4 ? word.replace(/s$/, '') : word;
        const tokens = new Set((normalize(text).match(/[a-z0-9]{3,}/g) || []).map(singular));
        return words.filter(word => tokens.has(singular(word)));
    }
    function matches(words, text) {
        const hits = matchingTerms(words, text);
        return hits.length > 0 && hits.length * 3 >= words.length * 2;
    }
    function webQuery(scope, text) {
        if (!scope.words || scope.message.length > 220 || /[\r\n@]|https?:\/\/|\d{7,}/i.test(scope.message)) return '';
        const keywords = matchingTerms(scope.words, text);
        if (!keywords.length) return '';
        const codes = normalize(scope.message).match(/\b[a-z]{2,8}(?:-[a-z0-9]{2,6}){1,5}\b/g) || [];
        const modifiers = normalize(scope.message + ' ' + (scope.followup || '')).match(/\b(?:normativa|oficiales|recomendaciones|noticias|avances|cambios|estudios|version|vigentes?|actual(?:es)?|20\d\d)\b/g) || [];
        return [...new Set([...codes.filter(code => normalize(text).includes(code)), ...keywords, ...modifiers])].join(' ').slice(0, 220);
    }
    window.aliothChatPolicy = { classify, matches, webQuery, limit };
})();
