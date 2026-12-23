const ALIOTH_VERSION = '3.2.74';
window.ALIOTH_VERSION = ALIOTH_VERSION;

const ALIOTH_CHANGELOG = [
    {
        version: '3.2.74',
        date: '2026-12-23',
        items: [{ type: 'fix', text: 'El visor y las miniaturas cargan los sombreados corregidos desde la primera apertura del PDF, sin recargar el editor.' }]
    },
    {
        version: '3.2.73',
        date: '2026-12-22',
        items: [{ type: 'fix', text: 'Corrección de fondos rosas y rayados ausentes. Mayor nitidez en pantallas de alta resolución y recuperación local de páginas con errores de visualización.' }]
    },
    {
        version: '3.2.72',
        date: '2026-12-20',
        items: [{ type: 'improve', text: 'Avisos de versiones, descarga autorizada y restauración de versiones compatibles desde Preferencias. Las claves permanecen en el equipo.' }]
    },
    {
        version: '3.2.63',
        date: '2026-12-19',
        items: [{ type: 'fix', text: 'Preferencias distingue los modelos del catálogo de las respuestas verificadas e identifica los límites comunicados por Gemini. El editor prioriza Helium cuando es compatible.' }]
    },
    {
        version: '3.2.62',
        date: '2026-12-19',
        items: [
            { type: 'improve', text: 'La traducción reutiliza los ajustes de texto y agrupa los errores por página para reconstruir la copia más rápido.' },
            { type: 'fix', text: 'Los enlaces conservan sus destinos al traducir y guardar el PDF, incluso entre páginas idénticas.' }
        ]
    },
    {
        version: '3.2.61',
        date: '2026-12-19',
        items: [{ type: 'improve', text: 'Consulta los modelos disponibles por clave para chat, traducción y visión. Puedes probar su respuesta y ver qué alternativa sustituye a un modelo retirado.' }]
    },
    {
        version: '3.2.60',
        date: '2026-12-19',
        items: [{ type: 'improve', text: 'Comprueba una clave de API o todas desde Preferencias. Cada prueba muestra el resultado, la fecha y el tiempo de respuesta.' }]
    },
    {
        version: '3.2.59',
        date: '2026-12-19',
        items: [{ type: 'improve', text: 'Preferencias muestra qué claves de API tuvieron problemas en esta sesión y distingue los rechazos de los límites de uso y los errores de conexión.' }]
    },
    {
        version: '3.2.58',
        date: '2026-12-19',
        items: [{ type: 'improve', text: 'Al abrir un PDF, el editor prepara la primera página antes de cambiar de pestaña y omite la bienvenida en las aperturas rápidas.' }]
    },
    {
        version: '3.2.57',
        date: '2026-12-19',
        items: [{ type: 'fix', text: '<strong>Inicio tras la suspensión</strong> · Si la carga local se interrumpe, Alioth recupera los módulos incluidos en la aplicación y comprueba los controles de la ventana antes de habilitar el editor.' }]
    },
    {
        version: '3.2.56',
        date: '2026-12-09',
        items: [
            { type: 'fix', text: '<strong>Estabilidad gráfica:</strong> Las páginas PDF se dibujan en CPU, igual que PDF.js, y ya no provocan caídas de WebView2 (GPU, código 34) con fuentes Type 3 ni otros contenidos complejos.' },
            { type: 'fix', text: '<strong>Recuperación de arranque WebView2:</strong> Si el perfil compartido ya tiene una instancia activa con distintas opciones gráficas (0x8007139F), la ventana adapta automáticamente su entorno sin entrar en un bucle de error.' }
        ]
    },
    {
        version: '3.2.55',
        date: '2026-12-07',
        items: [{ type: 'fix', text: '<strong>Enlaces internos:</strong> Los enlaces del índice abren su página de destino en el mismo PDF.' }]
    },
    {
        version: '3.2.54',
        date: '2026-12-01',
        items: [
            { type: 'fix', text: '<strong>Vista en cuadrícula de miniaturas:</strong> Ocupa toda la pantalla de forma independiente a la escala configurada en Preferencias → Apariencia (cabecera, barra lateral y cinta), ocultando la barra de título, las pestañas de colapso y los botones flotantes.' }
        ]
    },
    {
        version: '3.2.51',
        date: '2026-11-21',
        items: [
            { type: 'improve', text: '<strong>OCR rápido e inteligente:</strong> Aplicar OCR acelera la detección en páginas escaneadas y preserva fondos, membretes y marcas de agua con inpainting adaptativo.' },
            { type: 'fix', text: '<strong>Edición de texto precisa:</strong> Captura continua de selecciones multipalabra en una línea sin fusionar columnas, ajuste automático de línea base y retención de tipografía Bold.' },
            { type: 'fix', text: '<strong>Atajos de teclado en el editor:</strong> Escribir la letra H o caracteres de herramienta no reinicia el cursor ni interrumpe la edición en curso.' },
            { type: 'improve', text: '<strong>Seguridad de documentos:</strong> Bloqueo de macros en la conversión de Office y protección automática para evitar invalidar PDFs con firma digital.' }
        ]
    },
    {
        version: '3.2.50',
        date: '2026-11-20',
        items: [{ type: 'fix', text: 'La edición de texto verifica el PDF antes de aplicar el cambio y conserva los recursos gráficos de la página.' }]
    },
    {
        version: '3.2.49',
        date: '2026-11-20',
        items: [
            { type: 'new', text: '<strong>Edición de imágenes:</strong> Selecciona una imagen incrustada con un clic o arrastra para seleccionar un área de un escaneo. Puedes moverla, redimensionarla o borrarla, con Deshacer y Rehacer.' },
            { type: 'new', text: '<strong>Preferencias → Apariencia:</strong> Acceso a Temas y colores y escala independiente para la cabecera, la barra lateral y la cinta. Los cambios se aplican en vivo y se guardan automáticamente.' },
            { type: 'fix', text: '<strong>Ajustar al ancho:</strong> Conserva la página activa y la posición dentro de ella al cambiar el zoom.' },
            { type: 'improve', text: '<strong>Selectores de color:</strong> Muestras cuadradas con esquinas redondeadas en la cinta y los modales.' }
        ]
    },
    {
        version: '3.2.48',
        date: '2026-11-19',
        items: [
            { type: 'fix', text: '<strong>Arranque en Windows:</strong> Alioth reintenta las lecturas locales que se atascan. Si la interfaz sigue sin responder, intenta abrir la vista sin aceleración gráfica durante esa sesión.' }
        ]
    },
    {
        version: '3.2.44',
        date: '2026-11-19',
        items: [
            { type: 'fix', text: '<strong>Protección PDF:</strong> Guardar como conserva la contraseña y las restricciones en los siguientes guardados de la sesión. Se aplica la mitigación de Mozilla para PDF.js y la CLI conserva el cifrado y los permisos en las operaciones compatibles.' },
            { type: 'fix', text: '<strong>OCR:</strong> Reconoce español e inglés con los recursos incluidos y permite reintentar tras un fallo.' },
            { type: 'improve', text: '<strong>Automatización:</strong> Reemplaza las coincidencias verificadas y ofrece limpiar los datos ocultos al censurar.' }
        ]
    },
    {
        version: '3.2.42',
        date: '2026-11-19',
        items: [
            { type: 'improve', text: '<strong>Quitar fondo:</strong> Conserva la resolución original y la transparencia al guardar, incluso con compresión. La cinta de Imagen incorpora un control de nitidez.' }
        ]
    },
    {
        version: '3.2.40',
        date: '2026-11-18',
        items: [
            { type: 'new', text: '<strong>Zoom del documento:</strong> Control flotante con porcentaje editable y opción para ajustar la página completa.' }
        ]
    },
    {
        version: '3.2.39',
        date: '2026-11-18',
        items: [
            { type: 'new', text: '<strong>CLI y MCP:</strong> El ejecutable del editor también ejecuta comandos PDF y sirve MCP por stdio. El paquete incluye el servidor MCP independiente.' },
            { type: 'fix', text: '<strong>Guardar como:</strong> La copia se abre con el nombre y la ubicación elegidos. Los guardados siguientes usan ese destino.' },
            { type: 'fix', text: '<strong>Selección de páginas:</strong> Girar y voltear se aplican a todas las páginas seleccionadas en las miniaturas.' }
        ]
    },
    {
        version: '3.2.37',
        date: '2026-11-09',
        items: [
            { type: 'improve', text: '<strong>Motor avanzado:</strong> Las herramientas de imágenes, tablas y censura cargan el motor cuando lo necesitan y permiten reintentar si falla.' },
            { type: 'fix', text: '<strong>Imágenes incrustadas:</strong> La edición usa la página correcta del PDF después de insertar o reordenar páginas.' }
        ]
    },
    {
        version: '3.2.36',
        date: '2026-11-05',
        items: [
            { type: 'improve', text: '<strong>Fuentes:</strong> Usa las fuentes instaladas de Windows para la vista y la exportación, con alternativas libres cuando falten.' },
            { type: 'improve', text: '<strong>Distribución:</strong> Construcción reproducible con dependencias fijadas y exclusión de la configuración personal.' }
        ]
    },
    {
        version: '3.2.35',
        date: '2026-11-04',
        items: [
            { type: 'fix', text: '<strong>Procesos huérfanos:</strong> Limpieza de procesos propios de Alioth que perdieron su ventana, tras verificar su identidad y propietario.' }
        ]
    },
    {
        version: '3.2.34',
        date: '2026-11-04',
        items: [
            { type: 'fix', text: '<strong>Arrastrar y soltar:</strong> Guarda los cambios en el archivo de origen y conserva su ruta al insertar otros PDF.' },
            { type: 'fix', text: '<strong>Vista ocupada:</strong> Espera la respuesta de WebView2 y conserva los cambios en memoria cuando la vista se recupera.' }
        ]
    },
    {
        version: '3.2.33',
        date: '2026-10-22',
        items: [
            { type: 'fix', text: '<strong>Reapertura del portable:</strong> El servidor local se mantiene activo durante la reapertura y mientras haya una ventana del editor en uso.' }
        ]
    },
    {
        version: '3.2.25',
        date: '2026-10-21',
        items: [
            { type: 'improve', text: '<strong>Inicio:</strong> El editor arranca con una pestaña vacía y conserva las preferencias y el modo lectura.' }
        ]
    },
    {
        version: '3.2.23',
        date: '2026-10-21',
        items: [
            { type: 'fix', text: '<strong>Guardado seguro:</strong> Espera las ediciones de texto pendientes y protege el archivo ante escrituras simultáneas y cambios externos.' },
            { type: 'improve', text: '<strong>Uso de recursos:</strong> Carga diferida de los PDF y límites de memoria para miniaturas e historial.' },
            { type: 'fix', text: '<strong>Traducción:</strong> El PDF exportado conserva el texto original junto a la traducción cuando se guarda como notas.' }
        ]
    },
    {
        version: '3.2.22',
        date: '2026-10-21',
        items: [
            { type: 'new', text: '<strong>Ventana nativa de Windows:</strong> WebView2 integra las pestañas en la barra de título y ofrece controles para recuperar la vista si falla.' },
            { type: 'fix', text: '<strong>Migración a WebView2:</strong> La transferencia conserva los datos y preferencias locales.' }
        ]
    },
    {
        version: '3.2.19',
        date: '2026-10-19',
        items: [
            { type: 'new', text: '<strong>Temas:</strong> Ajustes independientes para los modos claro y oscuro, temas personalizados y favoritos reordenables.' }
        ]
    },
    {
        version: '3.2.6',
        date: '2026-10-18',
        items: [
            { type: 'new', text: '<strong>Preferencias:</strong> Añade ayuda integrada y atajos personalizables conectados con la paleta de comandos.' },
            { type: 'improve', text: '<strong>Búsqueda en el PDF:</strong> Control flotante al que se accede con Ctrl+F.' }
        ]
    },
    {
        version: '3.2.0',
        date: '2026-10-18',
        items: [
            { type: 'new', text: '<strong>Edición de texto:</strong> Reemplaza texto nativo directamente en el contenido del PDF.' },
            { type: 'new', text: '<strong>Paleta de comandos:</strong> Busca herramientas y acciones con Ctrl+K.' },
            { type: 'new', text: '<strong>Capas y propiedades:</strong> Control de visibilidad de capas PDF y un inspector de seguridad, fuentes y propiedades avanzadas.' },
            { type: 'new', text: '<strong>Vista de libro:</strong> Muestra dos páginas lado a lado con la opción de dejar la portada sola.' },
            { type: 'improve', text: '<strong>Combinar PDF:</strong> Conserva los marcadores de cada documento en su propia sección.' }
        ]
    },
    {
        version: '3.1.1',
        date: '2026-09-30',
        items: [
            { type: 'new', text: '<strong>Captura inteligente:</strong> Busca imágenes similares, traduce o pide una explicación de un área del documento.' }
        ]
    },
    {
        version: '3.1.0',
        date: '2026-09-28',
        items: [
            { type: 'new', text: '<strong>Inicio de la serie pública:</strong> Alioth PDF Editor adopta la numeración 3.x para sus versiones de producción.' },
            { type: 'fix', text: '<strong>Portable de Windows:</strong> Verifica el certificado incluido y registra la ruta del ejecutable para abrir archivos PDF.' }
        ]
    }
];

window.ALIOTH_CHANGELOG = ALIOTH_CHANGELOG;
