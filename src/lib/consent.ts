import type { AppSettings, LinkRow } from '../types';
import { sha256Hex } from './crypto';

export const CONSENT_VERSION = '2026.12-v1';

export function buildConsentText(settings: AppSettings, link: Pick<LinkRow, 'owner_name' | 'purpose' | 'max_photos' | 'retention_days'>): string {
  const owner = link.owner_name;
  const purpose = link.purpose;
  const photos = link.max_photos;
  const retention = link.retention_days;
  return [
    `Ao marcar a caixa de consentimento, você autoriza a captura de até ${photos} fotografia(s) pela câmera deste dispositivo e o envio seguro das imagens para ${owner}, responsável por este link, com a finalidade de: ${purpose}.`,
    `As fotografias serão armazenadas em ambiente privado da plataforma ${settings.platformName} por até ${retention} dia(s), contadas da data de recebimento, e poderão ser acessadas apenas pelo responsável pelo link e pelos administradores autorizados da plataforma.`,
    `Não coletamos sua localização, dados biométricos, documentos ou informações de identificação pessoal. A câmera só será ativada após o seu consentimento e a autorização do navegador. Você pode interromper a captura a qualquer momento e solicitar a exclusão das imagens ao responsável pelo link.`,
    `Base legal: consentimento do titular (art. 7º, inciso I, da Lei nº 13.709/2018 — LGPD). O consentimento pode ser revogado, e os direitos previstos na LGPD podem ser exercidos junto ao responsável pelo link ou pelo contato informado na Política de Privacidade.`,
  ].join('\n\n');
}

export async function consentTextHash(text: string): Promise<string> {
  return sha256Hex(text);
}
