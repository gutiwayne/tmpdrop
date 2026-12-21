package web

import "embed"

//go:embed index.html decrypt.html app.js e2e.js zip.js decrypt.js sw.js i18n.js style.css fonts
var FS embed.FS
