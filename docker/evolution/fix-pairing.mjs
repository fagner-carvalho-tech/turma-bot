/**
 * Corrige o pareamento por QR no Baileys 7.0.0-rc.9 (o que vem na Evolution 2.3.8).
 *
 * Desde o fim de julho/2026 o WhatsApp manda "companion_reg_refresh" depois que o QR é lido,
 * invalidando o segredo que está no QR. O Baileys antigo ignora o aviso, e o celular mostra
 * "não foi possível conectar". Aqui: gera um segredo novo e redesenha o mesmo QR.
 * Também usa o formato atual do QR (prefixo wa.me + id do navegador), como no rc14.
 *
 * Origem: WhiskeySockets/Baileys#2765 e evolution-foundation/evolution-api#2727 / #2759.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const file = '/evolution/node_modules/baileys/lib/Socket/socket.js';
let s = readFileSync(file, 'utf8');

const swap = (from, to) => {
  if (s.split(from).length !== 2) throw new Error(`Trecho não encontrado (ou repetido) no Baileys: ${from}`);
  s = s.replace(from, () => to);
};

swap(
  `    // QR gen
    ws.on('CB:iq,type:set,pair-device'`,
  `    let refreshPairingQR; // redesenha o QR atual
    // o servidor aposentou o segredo do QR de um aparelho ainda não pareado
    ws.on('CB:notification,type:companion_reg_refresh', (node) => {
        const known = getBinaryNodeChild(node, 'companion_reg_refresh') || getBinaryNodeChild(node, 'pair-device-rotate-qr');
        if (!known || creds.me) {
            return;
        }
        creds.advSecretKey = randomBytes(32).toString('base64');
        ev.emit('creds.update', { advSecretKey: creds.advSecretKey });
        logger.info({ id: node.attrs.id }, 'companion_reg_refresh: novo segredo, redesenhando o QR');
        refreshPairingQR?.();
    });
    // QR gen
    ws.on('CB:iq,type:set,pair-device'`,
);
swap(`        const advB64 = creds.advSecretKey;\n`, `        const platformId = { Chrome: 1, Edge: 2, Firefox: 3, IE: 4, Opera: 5, Safari: 6 }[browser[1]] ?? 9;\n`);
swap(
  `            const qr = [ref, noiseKeyB64, identityKeyB64, advB64].join(',');
            ev.emit('connection.update', { qr });
`,
  `            refreshPairingQR = () => ev.emit('connection.update', {
                qr: 'https://wa.me/settings/linked_devices#' + [ref, noiseKeyB64, identityKeyB64, creds.advSecretKey, platformId].join(',')
            });
            refreshPairingQR();
`,
);

writeFileSync(file, s);
console.log('Pareamento corrigido em', file);
