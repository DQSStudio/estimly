// Allegati PDF del preventivo (caricati dallo studio, visibili e firmabili online dal cliente).
// Regole:
// - solo PDF veri (firma %PDF all'inizio del file);
// - massimo 4 MB in tutto per preventivo (somma dei PDF allegati, prima della codifica base64);
// - i byte stanno nello store 'quote-attachments' (non nel record dello studio), e nel record del
//   preventivo resta solo l'elenco { id, nome, size } in client.allegatiPdf.
import { PDFDocument } from 'pdf-lib';

export const ATTACH_STORE = 'quote-attachments';
export const MAX_ATTACH_TOTAL_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACH_FILES = 10;

export function attachmentKey(key, quoteId, attId){
  return `${key}__${quoteId}__${attId}`;
}

export function listOf(client){
  return Array.isArray(client && client.allegatiPdf) ? client.allegatiPdf : [];
}

export function totalBytes(list){
  return list.reduce((sum, a) => sum + (Number(a.size) || 0), 0);
}

// Decodifica base64 e controlla che sia un PDF. Ritorna { bytes } oppure { error }.
export function decodePdfBase64(b64){
  let bytes;
  try{
    bytes = Uint8Array.from(atob(String(b64)), c => c.charCodeAt(0));
  }catch(err){
    return { error: 'file_non_valido' };
  }
  if(bytes.length < 5 || String.fromCharCode(...bytes.subarray(0, 5)) !== '%PDF-') return { error: 'file_non_pdf' };
  return { bytes };
}

// Unisce, nell'ordine: documento base (preventivo + lettera di incarico), poi ogni allegato.
// Se un allegato non si può leggere lancia un errore: meglio non consegnare un documento
// incompleto che sembri completo.
export async function mergeWithAttachments(baseBytes, attachmentBytesList){
  if(!attachmentBytesList.length) return baseBytes;
  const out = await PDFDocument.create();
  for(const b of [baseBytes, ...attachmentBytesList]){
    const src = await PDFDocument.load(b, { ignoreEncryption: true });
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach(p => out.addPage(p));
  }
  return new Uint8Array(await out.save());
}

// Legge dallo store i byte di tutti gli allegati del preventivo, nell'ordine dell'elenco.
export async function loadAttachmentBytes(store, key, quoteId, list){
  const out = [];
  for(const a of list){
    const bytes = await store.get(attachmentKey(key, quoteId, a.id), { type: 'arrayBuffer' });
    if(!bytes) throw new Error('allegato_mancante');
    out.push(new Uint8Array(bytes));
  }
  return out;
}
