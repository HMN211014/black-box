-- Black BOX · tablas de usuarios en D1
-- Pégalo completo en: Cloudflare > D1 > tu base > Console > Execute.
-- (Es seguro ejecutarlo más de una vez: no borra nada.)

CREATE TABLE IF NOT EXISTS presencia (
  dispositivo TEXT NOT NULL,
  plataforma TEXT NOT NULL,
  usuario_hash TEXT,
  actividad INTEGER NOT NULL,
  PRIMARY KEY (dispositivo, plataforma)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS presencia_actividad ON presencia (actividad);
CREATE INDEX IF NOT EXISTS presencia_usuario ON presencia (usuario_hash, actividad);

CREATE TABLE IF NOT EXISTS usuarios (
  correo  TEXT PRIMARY KEY,
  salt    TEXT NOT NULL,
  hash    TEXT NOT NULL,
  creado  INTEGER NOT NULL,
  vence   INTEGER NOT NULL DEFAULT 0,     -- hasta cuándo tiene plan por días (milisegundos)
  plan    TEXT,                           -- gratis | basico | plus | pedidos | distribuidor (gratis y distribuidor guardan vence = 4102444800000, sin fecha de fin)
  vales   INTEGER NOT NULL DEFAULT 0,     -- películas por canjear (plan "Películas por pedido")
  canje   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sesiones (
  token   TEXT PRIMARY KEY,
  correo  TEXT NOT NULL,
  creado  INTEGER NOT NULL,
  expira  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sesiones_correo ON sesiones (correo);

CREATE TABLE IF NOT EXISTS codigos (
  codigo      TEXT PRIMARY KEY,
  plan        TEXT NOT NULL,
  dias        INTEGER,
  peliculas   INTEGER,
  creado      INTEGER NOT NULL,
  nombre      TEXT NOT NULL DEFAULT '',
  usado_por   TEXT,
  usado_fecha INTEGER
) WITHOUT ROWID;

-- Ubicación aproximada del canje; se guarda país/ciudad, nunca la IP.
CREATE TABLE IF NOT EXISTS codigos_canje_info (
  codigo   TEXT PRIMARY KEY,
  pais     TEXT,
  ciudad   TEXT,
  canjeado INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS lista (
  correo  TEXT NOT NULL,
  titulo  TEXT NOT NULL,
  tmdb    INTEGER,
  fecha   INTEGER NOT NULL,
  PRIMARY KEY (correo, titulo)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS pedidos (
  id      TEXT PRIMARY KEY,
  correo  TEXT NOT NULL,
  tmdb    INTEGER,
  tipo    TEXT,
  titulo  TEXT,
  anio    TEXT,
  poster  TEXT,
  estado  TEXT NOT NULL DEFAULT 'pendiente',
  creado  INTEGER NOT NULL,
  listo   INTEGER,
  vale    INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pedidos_correo ON pedidos (correo);

CREATE TABLE IF NOT EXISTS intentos (
  clave   TEXT PRIMARY KEY,
  n       INTEGER NOT NULL,
  expira  INTEGER NOT NULL
) WITHOUT ROWID;

-- Solo se usa si el bucket de R2 (DATOS) no está conectado
CREATE TABLE IF NOT EXISTS datos (
  correo  TEXT PRIMARY KEY,
  json    TEXT NOT NULL
) WITHOUT ROWID;

-- Películas y series publicadas desde el panel de admin (antes estaban en KV).
-- El Worker también las crea solo la primera vez, así que ejecutar esto es opcional.
-- "episodios" guarda los enlaces sueltos por capítulo como JSON: {"1x1":"https://…","1x2":"https://…"}
CREATE TABLE IF NOT EXISTS publicados (
  tmdb      INTEGER PRIMARY KEY,
  titulo    TEXT NOT NULL,
  tipo      TEXT NOT NULL DEFAULT 'pelicula',   -- pelicula | serie
  link      TEXT NOT NULL DEFAULT '',           -- enlace de la película, o plantilla {t}/{e} de la serie
  episodios TEXT NOT NULL DEFAULT '{}',
  novedades TEXT NOT NULL DEFAULT '{}',        -- cuándo entró cada capítulo: {"1x1": fecha}; "*" = serie completa
  creado    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  clave TEXT PRIMARY KEY,
  valor TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS comentarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  correo TEXT,
  mensaje TEXT NOT NULL,
  creado INTEGER NOT NULL,
  atendido INTEGER NOT NULL DEFAULT 0,
  dispositivo_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS comentarios_creado ON comentarios (creado DESC);
CREATE INDEX IF NOT EXISTS comentarios_dispositivo ON comentarios (dispositivo_hash, creado);

-- Conteo agregado de reproducciones para el carrusel principal. Los eventos no guardan cuentas ni IP.
CREATE TABLE IF NOT EXISTS reproducciones (
  tmdb INTEGER NOT NULL,
  tipo TEXT NOT NULL,
  titulo TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  actualizado INTEGER NOT NULL,
  PRIMARY KEY (tipo, tmdb)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reproducciones_eventos (
  evento TEXT PRIMARY KEY,
  fecha INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reproducciones_plataformas (
  tmdb INTEGER NOT NULL,
  tipo TEXT NOT NULL,
  plataforma TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tipo, tmdb, plataforma)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reproducciones_dispositivos (
  tmdb INTEGER NOT NULL,
  tipo TEXT NOT NULL,
  plataforma TEXT NOT NULL,
  dispositivo_hash TEXT NOT NULL,
  PRIMARY KEY (tipo, tmdb, plataforma, dispositivo_hash)
) WITHOUT ROWID;

-- Colecciones del inicio creadas desde el panel de admin (también se crea sola la primera vez).
-- "datos" es el JSON de la colección tal como la arma el panel.
CREATE TABLE IF NOT EXISTS colecciones (
  id     TEXT PRIMARY KEY,
  datos  TEXT NOT NULL,
  creado INTEGER NOT NULL
);

-- Enlaces compartidos y aperturas. Los pedidos anónimos guardan una huella hash de IP (no la IP original).
CREATE TABLE IF NOT EXISTS enlaces_compartidos (
  token   TEXT PRIMARY KEY,
  tipo    TEXT NOT NULL,
  destino TEXT NOT NULL,
  titulo  TEXT NOT NULL,
  creado  INTEGER NOT NULL,
  revocado INTEGER NOT NULL DEFAULT 0,
  nombre  TEXT NOT NULL DEFAULT '',
  limite  INTEGER NOT NULL DEFAULT 0   -- segundos de prueba corta (0 = enlace normal)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS aperturas_compartidas (
  token       TEXT NOT NULL,
  dispositivo TEXT NOT NULL,
  plataforma  TEXT NOT NULL,
  navegador   TEXT NOT NULL,
  ciudad      TEXT NOT NULL DEFAULT '',
  region      TEXT NOT NULL DEFAULT '',
  pais        TEXT NOT NULL DEFAULT '',
  primera     INTEGER NOT NULL,
  ultima      INTEGER NOT NULL,
  aperturas   INTEGER NOT NULL DEFAULT 1,
  descargas   INTEGER NOT NULL DEFAULT 0,
  prueba_inicio INTEGER NOT NULL DEFAULT 0,   -- inicio de la prueba corta (enlaces con límite)
  PRIMARY KEY (token, dispositivo)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS solicitudes_compartidas (
  token       TEXT NOT NULL,
  tmdb        INTEGER NOT NULL,
  dispositivo TEXT NOT NULL,
  ip_hash     TEXT NOT NULL DEFAULT '',
  pedido      TEXT NOT NULL UNIQUE,
  creado      INTEGER NOT NULL,
  PRIMARY KEY (token, tmdb)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS solicitudes_compartidas_dispositivo ON solicitudes_compartidas (token, dispositivo, creado);
CREATE INDEX IF NOT EXISTS aperturas_compartidas_token ON aperturas_compartidas (token);

-- Secciones temáticas del inicio o de una colección (como "Huluween"): franja con carrusel + página propia.
-- "datos" es el JSON de la sección tal como la arma el panel (también se crea sola la primera vez).
CREATE TABLE IF NOT EXISTS secciones (
  id     TEXT PRIMARY KEY,
  datos  TEXT NOT NULL,
  creado INTEGER NOT NULL
);

-- Teléfonos que reciben notificaciones push (aviso de "tu pedido está listo").
-- El Worker también la crea solo la primera vez, así que ejecutar esto es opcional.
CREATE TABLE IF NOT EXISTS dispositivos (
  token      TEXT PRIMARY KEY,
  correo     TEXT NOT NULL,
  plataforma TEXT,
  creado     INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS dispositivos_correo ON dispositivos (correo);

-- Cuentas bloqueadas desde el panel de admin (lista de códigos). El Worker también la crea solo la primera vez, así que ejecutar esto es opcional.
CREATE TABLE IF NOT EXISTS usuarios_bloqueados (
  correo TEXT PRIMARY KEY,
  fecha  INTEGER NOT NULL
) WITHOUT ROWID;

-- Cuentas creadas o vinculadas con Google ("Continuar con Google"). El servidor también crea esta tabla solo la primera vez.
CREATE TABLE IF NOT EXISTS cuentas_google (
  sub     TEXT PRIMARY KEY,               -- identificador estable de la persona en Google
  correo  TEXT NOT NULL,                  -- correo de la cuenta en Black BOX
  creado  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS cuentas_google_correo ON cuentas_google (correo);

-- Sesiones cerradas porque la cuenta se abrió en otro dispositivo (para avisar el motivo)
CREATE TABLE IF NOT EXISTS sesiones_reemplazadas (token TEXT PRIMARY KEY, fecha INTEGER NOT NULL) WITHOUT ROWID;

-- Reproducciones simultáneas por cuenta (latido de cada reproductor abierto)
CREATE TABLE IF NOT EXISTS pantallas_activas (correo TEXT NOT NULL, id TEXT NOT NULL, latido INTEGER NOT NULL, PRIMARY KEY (correo, id)) WITHOUT ROWID;

-- Película de un enlace compartido añadida a Pedidos de una cuenta (una vez por enlace y cuenta)
CREATE TABLE IF NOT EXISTS reclamos_compartidos (token TEXT NOT NULL, correo TEXT NOT NULL, creado INTEGER NOT NULL, PRIMARY KEY (token, correo));
