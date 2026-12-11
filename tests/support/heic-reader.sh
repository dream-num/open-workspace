#!/bin/sh
# Stands in for the HEIC reader an operator installs (services/covers/README.md): called with the picture and the PNG
# to write, it writes one 60 by 30, its left half red and its right half blue, and reads no HEIC. tests/image-server.spec.ts.
[ -s "$1" ] && {
  printf '\211\120\116\107\015\012\032\012\000\000\000\015\111\110\104\122\000\000\000\074\000\000\000\036\010\002\000\000'
  printf '\000\377\372\352\030\000\000\000\063\111\104\101\124\170\332\355\316\261\015\000\000\014\203\060\376\177\272\275'
  printf '\042\233\045\146\344\256\106\315\306\027\064\064\064\064\064\064\064\064\064\064\064\064\064\064\064\064\064\064'
  printf '\064\364\352\375\265\303\001\142\277\346\110\331\000\000\000\000\111\105\116\104\256\102\140\202'
} > "$2"
