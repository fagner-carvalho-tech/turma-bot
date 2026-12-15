# Evolution API 2.3.8 + correção do pareamento por QR code ("Não foi possível conectar o dispositivo").
# Ver fix-pairing.mjs. Quando sair uma versão oficial corrigida, volte a usar a imagem direta no compose.
FROM evoapicloud/evolution-api:v2.3.8
COPY fix-pairing.mjs /tmp/fix-pairing.mjs
RUN node /tmp/fix-pairing.mjs && node --check node_modules/baileys/lib/Socket/socket.js && rm /tmp/fix-pairing.mjs
