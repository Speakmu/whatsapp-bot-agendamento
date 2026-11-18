import Ionicons from '@expo/vector-icons/Ionicons';
import * as Clipboard from 'expo-clipboard';
import * as Linking from 'expo-linking';
import { Image } from 'expo-image';
import * as SecureStore from 'expo-secure-store';
import firebase from 'firebase/compat/app';
import 'firebase/compat/auth';
import 'firebase/compat/firestore';
import {
  addDoc,
  collection,
  doc,
  getDocs,
  getFirestore,
  increment,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where
} from 'firebase/firestore';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert, FlatList, Keyboard, KeyboardAvoidingView, Modal, Platform,
  ScrollView,
  StatusBar, StyleSheet, Text, TextInput, TouchableOpacity,
  useWindowDimensions,
  View
} from 'react-native';
import {
  SafeAreaProvider,
  useSafeAreaInsets
} from 'react-native-safe-area-context';
import { finalizarPedido, checarDisponibilidadeCarrinho } from '../services/pedidoService';
import { firebaseConfig } from '../firebaseConfig';
import { clientConfig } from '../clientConfig';

// expo-secure-store usa o Keychain/Keystore nativo — não existe na web, e
// SecureStore.setItemAsync/getItemAsync lá simplesmente rejeitam a Promise.
// Isso quebrava silenciosamente o login (o catch chamava Alert.alert, que
// também não mostra nada na web — parecia que o botão "não fazia nada").
// Na web cai pra localStorage; fora da web, comportamento igual a antes.
async function storageSet(key: string, value: string): Promise<void> {
  if (Platform.OS === 'web') { try { window.localStorage.setItem(key, value); } catch { } return; }
  await SecureStore.setItemAsync(key, value);
}
async function storageGet(key: string): Promise<string | null> {
  if (Platform.OS === 'web') { try { return window.localStorage.getItem(key); } catch { return null; } }
  return SecureStore.getItemAsync(key);
}
async function storageDelete(key: string): Promise<void> {
  if (Platform.OS === 'web') { try { window.localStorage.removeItem(key); } catch { } return; }
  await SecureStore.deleteItemAsync(key);
}

// Alert.alert do react-native não mostra nada visível na web (só loga no
// console) — troca por window.alert/confirm nesse caso, mantendo a mesma
// assinatura (title, message, botões) usada no resto do arquivo.
function showAlert(title: string, message?: string, buttons?: { text: string; style?: string; onPress?: () => void }[]): void {
  if (Platform.OS !== 'web') { Alert.alert(title, message, buttons as any); return; }
  const texto = message ? `${title}\n\n${message}` : title;
  if (buttons && buttons.length > 1) {
    const confirmou = window.confirm(texto);
    const escolhido = confirmou
      ? buttons.find(b => b.style !== 'cancel')
      : buttons.find(b => b.style === 'cancel') || buttons[0];
    escolhido?.onPress?.();
  } else {
    window.alert(texto);
    buttons?.[0]?.onPress?.();
  }
}

// --- CONFIGURAÇÃO FIREBASE (centralizada em firebaseConfig.ts) ---
if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();
const dbModular = getFirestore(firebase.app() as any); // <--- ADICIONE ISTO PARA O CÓDIGO NOVO
const BRAND_GREEN = '#174e2a';
const BRAND_WHITE = '#ffffff';
const BRAND_NAME = clientConfig.nomeLoja;
// CPF reservado só pros revisores da App Store/Play Store testarem o fluxo de
// pagamento sem custo financeiro — o Mercado Pago está em produção de
// verdade, sem sandbox. Pedidos com esse CPF pulam o gateway e são
// aprovados na hora; nenhum cliente real teria justamente essa sequência.
// Nunca dispara nota fiscal (forma_pagamento marcada como dinheiro, que o
// painel já sabe pular da fila de emissão automática).
const CPF_REVISOR_LOJAS = '11111111111';
const BRAND_LOGO = clientConfig.logo;

// Identifica o payment_method_id (visa/master/...) pelo prefixo do número —
// o endpoint payment_methods/search?bin= do Mercado Pago não filtra de
// verdade com essa credencial (testado: devolve o catálogo inteiro, sempre
// os mesmos 79 resultados, com ou sem o parâmetro bin), então a bandeira
// tem que ser detectada localmente antes de cobrar via API direta.
function detectarPaymentMethodId(numero: string): string | null {
  const n = numero.replace(/\D/g, '');
  if (/^4/.test(n)) return 'visa';
  if (/^5[1-5]/.test(n) || /^2(2[2-9]|[3-6]\d|7[01])/.test(n)) return 'master';
  if (/^3[47]/.test(n)) return 'amex';
  if (/^(4011|4312|4389|4514|4573|6277|6362|6363|650[35]|6516|6550)/.test(n)) return 'elo';
  if (/^(606282|3841|637)/.test(n)) return 'hipercard';
  return null;
}

// Estilos de identidade configuráveis no GestorChef (Marketing & App)
const FONT_STYLE_MAP: Record<string, { fontFamily?: string; fontWeight?: any; fontStyle?: any }> = {
  italico: { fontFamily: Platform.OS === 'ios' ? 'Snell Roundhand' : 'serif', fontStyle: 'italic', fontWeight: '700' },
  classico: { fontFamily: 'serif', fontWeight: '700' },
  moderno: { fontFamily: Platform.OS === 'ios' ? 'System' : 'sans-serif', fontWeight: '800' },
  condensado: { fontFamily: Platform.OS === 'ios' ? 'System' : 'sans-serif-condensed', fontWeight: '700' },
};
const FONT_SIZE_MAP: Record<string, number> = { pequeno: 22, medio: 28, grande: 34 };

// --- Horário de funcionamento (configurado em configuracoes/bot no GestorChef) ---
// Mesma lógica do backend-bot/app.py (verificar_horario_funcionamento), pra
// app e bot do WhatsApp sempre concordarem se a loja está aberta ou não.
const NOMES_DIAS_SEMANA: Record<string, string> = { seg: 'Segunda', ter: 'Terça', qua: 'Quarta', qui: 'Quinta', sex: 'Sexta', sab: 'Sábado', dom: 'Domingo' };
const ORDEM_DIAS_SEMANA_JS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab']; // Date.getDay(): 0 = domingo

// Hora de Brasília (UTC-3, sem horário de verão), igual ao bot — não depende do
// fuso do celular. Os getters UTC do Date deslocado dão a data/hora de lá.
function agoraBrasilia() {
  const d = new Date(Date.now() - 3 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    dow: d.getUTCDay(), // 0 = domingo
    minutos: d.getUTCHours() * 60 + d.getUTCMinutes(),
    iso: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    ddmm: `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}`,
  };
}

function somarDias(iso: string, n: number): string {
  const [a, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10);
}

// Feriados/dias atípicos (configuracoes/bot -> datas_especiais). Mesma regra do
// bot: 'fechado' vence 'horario'; item malformado é ignorado.
function dataEspecialDoDia(datas: any, iso: string): any {
  if (!Array.isArray(datas)) return null;
  const validas = datas.filter((x: any) => {
    if (!x || typeof x !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(String(x.inicio || ''))) return false;
    const fim = String(x.fim || x.inicio);
    if (fim < x.inicio) return false;
    if (x.tipo === 'horario' && !(x.abre && x.fecha)) return false;
    return x.inicio <= iso && iso <= fim;
  });
  return validas.find((x: any) => x.tipo !== 'horario') || validas[0] || null;
}

// Período de férias (Config do Bot: ferias_ativo/inicio/fim/mensagem) — mesma regra
// do bot (verificar_ferias). Devolve o texto pronto se hoje está dentro, senão null.
function avisoFerias(ferias: any, hojeIso: string): string | null {
  if (!ferias || !ferias.ativo) return null;
  const ini = String(ferias.inicio || ''), fim = String(ferias.fim || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ini) || !/^\d{4}-\d{2}-\d{2}$/.test(fim)) return null;
  if (hojeIso < ini || hojeIso > fim) return null;
  const [va, vm, vd] = somarDias(fim, 1).split('-');
  const msg = String(ferias.mensagem || '').trim() || 'Estamos de férias no momento e voltamos no dia {data_volta}. Até lá!';
  return msg.replace('{data_volta}', `${vd}/${vm}/${va}`);
}

function calcularHorarioFuncionamento(horarioCfg: any, datasEspeciais?: any, ferias?: any): { aberto: boolean; texto: string } {
  const dias = (horarioCfg && horarioCfg.dias) || {};
  const partes: string[] = [];
  ['seg', 'ter', 'qua', 'qui', 'sex', 'sab', 'dom'].forEach(chave => {
    const d = dias[chave];
    if (d && d.aberto && d.abre && d.fecha) partes.push(`${NOMES_DIAS_SEMANA[chave]} ${d.abre}-${d.fecha}`);
  });
  let texto = partes.length ? `Horário de funcionamento: ${partes.join('; ')}` : 'Horário a confirmar';

  const agora = agoraBrasilia();
  const avisoDeFerias = avisoFerias(ferias, agora.iso);
  if (avisoDeFerias) return { aberto: false, texto: avisoDeFerias };
  let diaCfg: any;
  const especial = dataEspecialDoDia(datasEspeciais, agora.iso);
  if (especial && especial.tipo !== 'horario') {
    // Fechado o dia todo: mostra a mensagem da loja (ou o padrão) com a data de volta.
    let volta = somarDias(String(especial.fim || especial.inicio), 1);
    for (let i = 0; i < 60; i++) {
      const prox = dataEspecialDoDia(datasEspeciais, volta);
      if (!prox || prox.tipo === 'horario') break;
      volta = somarDias(volta, 1);
    }
    const [va, vm, vd] = volta.split('-');
    const motivo = String(especial.motivo || '').trim();
    const msg = String(especial.mensagem || '').trim() || `Hoje a loja está fechada${motivo ? ` (${motivo})` : ''}. Voltamos a atender no dia {data_volta}.`;
    return { aberto: false, texto: msg.replace('{data_volta}', `${vd}/${vm}/${va}`) };
  }
  if (especial) {
    texto = `Horário especial de hoje (${agora.ddmm}): ${especial.abre} às ${especial.fecha}`;
    diaCfg = { aberto: true, abre: especial.abre, fecha: especial.fecha };
  } else {
    if (!horarioCfg || !horarioCfg.ativo) return { aberto: true, texto };
    diaCfg = dias[ORDEM_DIAS_SEMANA_JS[agora.dow]];
  }
  if (!diaCfg || !diaCfg.aberto) return { aberto: false, texto };

  const abre = diaCfg.abre, fecha = diaCfg.fecha;
  if (!abre || !fecha) return { aberto: true, texto };

  const [h1, m1] = abre.split(':').map(Number);
  const [h2, m2] = fecha.split(':').map(Number);
  const minutosAgora = agora.minutos;
  const minutosAbre = h1 * 60 + m1;
  const minutosFecha = h2 * 60 + m2;
  const dentro = minutosFecha <= minutosAbre
    ? (minutosAgora >= minutosAbre || minutosAgora < minutosFecha) // fecha depois da meia-noite
    : (minutosAgora >= minutosAbre && minutosAgora < minutosFecha);
  return { aberto: dentro, texto };
}

// No navegador de computador (tela larga), o layout pensado pra celular ficava
// esticado de ponta a ponta — texto em linhas gigantes, cards deformados. Em vez
// de redesenhar tudo pra desktop, limita a largura a uma "moldura" de celular
// centralizada, igual a maioria dos apps web mobile-only faz (ex: WhatsApp Web
// mobile, apps de delivery). No app nativo (Platform.OS !== 'web') isso não
// muda nada — os estilos ficam vazios e o conteúdo ocupa a tela normalmente.
const ehWeb = Platform.OS === 'web';

export default function App() {
  return (
    <SafeAreaProvider>
      <View style={ehWeb ? webStyles.fundo : styles_none}>
        <View style={ehWeb ? webStyles.moldura : styles_none}>
          <AppCliente />
        </View>
      </View>
      <InstalarAppBanner />
    </SafeAreaProvider>
  );
}
const styles_none = { flex: 1 } as const;
// Mesmo número usado pra medir a largura real de imagens que precisam de
// tamanho exato em pixel (banner, carrossel) — tem que bater com o maxWidth
// da moldura abaixo, senão a imagem mede a janela inteira em vez da moldura.
const LARGURA_MAX_WEB = 480;
const webStyles = StyleSheet.create({
  fundo: {
    flex: 1,
    alignItems: 'center',
    backgroundColor: '#dfe3e6',
  },
  moldura: {
    flex: 1,
    width: '100%',
    maxWidth: LARGURA_MAX_WEB,
    backgroundColor: '#fff',
  },
});

// Só existe na versão web (o app nativo já é instalado de verdade, não
// precisa disso). Sem esse aviso, quase ninguém descobre sozinho que dá
// pra "Adicionar à Tela de Início" pra abrir em tela cheia — o link do
// WhatsApp sempre abre numa aba comum do navegador na primeira vez.
function InstalarAppBanner() {
  const [visivel, setVisivel] = useState(false);
  const [mostrarInstrucao, setMostrarInstrucao] = useState(false);
  const promptAdiado = useRef<any>(null);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let cancelado = false;
    (async () => {
      const jaFechou = await storageGet('instalar_app_fechado');
      if (jaFechou || cancelado) return;
      const jaInstalado =
        (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
        (window.navigator as any).standalone === true;
      if (jaInstalado) return;
      setVisivel(true);
    })();
    const aoOferecerInstalacao = (e: any) => {
      e.preventDefault();
      promptAdiado.current = e;
    };
    window.addEventListener('beforeinstallprompt', aoOferecerInstalacao);
    return () => {
      cancelado = true;
      window.removeEventListener('beforeinstallprompt', aoOferecerInstalacao);
    };
  }, []);

  if (Platform.OS !== 'web' || !visivel) return null;

  const ehIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);

  const fechar = async () => {
    setVisivel(false);
    await storageSet('instalar_app_fechado', '1');
  };

  const instalar = async () => {
    if (!ehIOS && promptAdiado.current) {
      promptAdiado.current.prompt();
      await promptAdiado.current.userChoice;
      promptAdiado.current = null;
      fechar();
      return;
    }
    setMostrarInstrucao(true);
  };

  return (
    <View style={estilosInstalarBanner.container} pointerEvents="box-none">
      <View style={estilosInstalarBanner.cartao}>
        {!mostrarInstrucao ? (
          <>
            <Text style={estilosInstalarBanner.texto}>📲 Adicione à tela inicial pra abrir mais rápido, em tela cheia!</Text>
            <View style={estilosInstalarBanner.botoes}>
              <TouchableOpacity onPress={instalar} style={estilosInstalarBanner.botaoPrimario}>
                <Text style={estilosInstalarBanner.textoBotaoPrimario}>Adicionar</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={fechar} style={estilosInstalarBanner.botaoSecundario}>
                <Text style={estilosInstalarBanner.textoBotaoSecundario}>Agora não</Text>
              </TouchableOpacity>
            </View>
          </>
        ) : (
          <>
            <Text style={estilosInstalarBanner.texto}>
              {ehIOS
                ? 'Toque no ícone de compartilhar (⬆️) na barra do navegador e depois em "Adicionar à Tela de Início".'
                : 'Abra o menu do navegador (⋮) e toque em "Adicionar à tela inicial" ou "Instalar app".'}
            </Text>
            <TouchableOpacity onPress={fechar} style={estilosInstalarBanner.botaoPrimario}>
              <Text style={estilosInstalarBanner.textoBotaoPrimario}>Entendi</Text>
            </TouchableOpacity>
          </>
        )}
      </View>
    </View>
  );
}

const estilosInstalarBanner = StyleSheet.create({
  container: {
    position: 'absolute' as any,
    left: 0, right: 0, bottom: 0,
    alignItems: 'center',
    padding: 12,
  },
  cartao: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#1f2937',
    borderRadius: 14,
    padding: 14,
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  texto: { color: '#fff', fontSize: 14, lineHeight: 20, marginBottom: 10 },
  botoes: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  botaoPrimario: { backgroundColor: '#ff5200', paddingVertical: 8, paddingHorizontal: 16, borderRadius: 8 },
  textoBotaoPrimario: { color: '#fff', fontWeight: '700', fontSize: 14 },
  botaoSecundario: { paddingVertical: 8, paddingHorizontal: 12 },
  textoBotaoSecundario: { color: '#cbd5e1', fontWeight: '600', fontSize: 14 },
});

interface Produto {
  id: string;
  nome: string;
  nome_exibicao?: string;
  preco: number | string;
  imagem_url?: string;
  ingredientes?: string;
}
interface SacolaProps {
  carrinho: any[];
  setCarrinho: React.Dispatch<React.SetStateAction<any[]>>;
  nome: string;
  setNome: (t: string) => void;
  telefone: string;
  setTelefone: (t: string) => void;
  cpf: string;
  endereco: string;
  setEndereco: (t: string) => void;
  observacao?: string;
  setObservacao?: (t: string) => void;
  bairro: string;
  setBairro: (t: string) => void;
  bairrosEntrega: string[];
  taxaEntrega: number;
  metodoPagamento: string;
  setMetodoPagamento: (t: string) => void;
  tipoEntrega: string;
  setTipoEntrega: (t: string) => void;
  calcularTotal: () => string;
  verificarOuCadastrar: () => void;
  carregandoLogin: boolean;
  setCarregandoLogin: (v: boolean) => void;
  insets: any;
  styles: any;
  usuarioId: string | undefined;
  setAbaAtiva: (aba: string) => void;
  finalizarPedido: (dados: any) => Promise<void>;
  processarPagamentoAPI: (dados: any) => void;
  setModalCartaoVisivel: (v: boolean) => void;
  setModalVisivel: (v: boolean) => void;
  setStatusPagamento: (s: 'sucesso' | 'erro') => void;
  processarPagamentoPix: () => void;
  tecladoVisivel: boolean;
  cupom?: string;
  setCupom?: (t: string) => void;
  aplicarCupom?: () => void;
  cupomAplicado?: any;
  lojaFechada?: boolean;
  horarioTexto?: string;
  calcularSubtotal?: () => number;
  calcularDesconto?: () => number;
  corMarca?: string;
  usarPontos?: boolean;
  setUsarPontos?: (v: boolean) => void;
  podeResgatar?: boolean;
  pontosPerfil?: number;
  calcularDescontoResgate?: () => number;
  pontosResgatados?: number;
  pontosACreditar?: number;
  dicaResgatePontos?: string;
}

interface PedidosProps {
  meusPedidos: any[];
  insets: any;
  styles: any;
  getCorStatus: (status: string) => string;
  onVerPix: (codigo: string) => void;
  tempoEstimadoEntrega: number;
  tempoEstimadoRetirada: number;
}
// Previsão de chegada/retirada mostrada no card do pedido, como cronômetro
// regressivo MM:SS. Só faz sentido enquanto o pedido está "na cozinha"
// (aguardando ou em preparo) — depois que sai pra entrega ou já foi
// concluído/cancelado o status já conta a história.
function restanteMsPedido(item: any, tempoEstimadoEntrega: number, tempoEstimadoRetirada: number, agora: number): { restanteMs: number; retirada: boolean } | null {
  if (!['PENDENTE_VALIDACAO', 'PENDENTE_PREPARO', 'EM_PREPARO', 'PRONTO_PARA_ENTREGA'].includes(item?.status)) return null;

  const horaPedido = item?.hora_pedido;
  const horaMs = horaPedido && typeof horaPedido.toMillis === 'function' ? horaPedido.toMillis() : null;
  if (!horaMs) return null; // serverTimestamp ainda não resolveu no cliente

  const retirada = String(item?.tipo_entrega || '').toUpperCase() === 'RETIRADA';
  const tempoTotalMs = (retirada ? tempoEstimadoRetirada : tempoEstimadoEntrega) * 60000;
  return { restanteMs: tempoTotalMs - (agora - horaMs), retirada };
}
function formatarMMSS(ms: number): string {
  const totalSeg = Math.max(0, Math.floor(ms / 1000));
  const mm = Math.floor(totalSeg / 60).toString().padStart(2, '0');
  const ss = (totalSeg % 60).toString().padStart(2, '0');
  return `${mm}:${ss}`;
}
// Texto amigável do status na aba "Meus Pedidos" (antes mostrava o nome
// técnico cru: "SAIU PARA ENTREGA", "CONCLUIDO"). Retirada e entrega têm
// finais diferentes.
function textoStatusPedido(item: any): string {
  const retirada = String(item?.tipo_entrega || '').toUpperCase() === 'RETIRADA';
  switch (item?.status) {
    case 'AGUARDANDO_PIX': return 'Aguardando PIX';
    case 'PENDENTE_VALIDACAO':
    case 'PENDENTE_PREPARO': return 'Recebido';
    case 'EM_PREPARO': return 'Em preparo';
    case 'PRONTO_PARA_ENTREGA': return retirada ? 'Pronto para retirada' : 'Pronto para entrega';
    case 'SAIU_PARA_ENTREGA': return '🛵 Saiu para entrega';
    case 'CONCLUIDO': return retirada ? '✅ Retirado' : '✅ Entregue';
    case 'CANCELADO': return 'Cancelado';
    default: return typeof item?.status === 'string' ? item.status.replace(/_/g, ' ') : 'Recebido';
  }
}

const SecaoPedidos = ({ meusPedidos, insets, styles, getCorStatus, onVerPix, tempoEstimadoEntrega, tempoEstimadoRetirada }: PedidosProps) => {
  // Tique local (1x/segundo) só enquanto essa aba está montada — não pesa o
  // resto do app, que não precisa re-renderizar a cada segundo.
  const [agora, setAgora] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setAgora(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <View style={{ flex: 1, backgroundColor: '#f9f9f9', paddingTop: insets.top }}>
      <Text style={[styles.tituloSecao, { margin: 15 }]}>Meus Pedidos 📋</Text>

      <FlatList
        data={meusPedidos}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => {
          // --- LÓGICA DE RECUPERAÇÃO DE DADOS ---
          // Tentamos pegar o array novo 'itens' ou o antigo 'itens_pedido'
          const listaItens = item.itens || item.itens_pedido;
          const valorExibicao = item.valor_total || item.total;
          const aguardandoPix = item.status === 'AGUARDANDO_PIX' && !!item.pix_copia_cola;
          // --------------------------------------

          return (
            <TouchableOpacity
              activeOpacity={aguardandoPix ? 0.7 : 1}
              disabled={!aguardandoPix}
              onPress={() => onVerPix(item.pix_copia_cola)}
              style={styles.cardPedido}
            >
              <View style={styles.linhaPedido}>
                <Text style={styles.idPedido}>Pedido #{item.id.slice(-4)}</Text>
                <Text style={[styles.statusBadge, { backgroundColor: getCorStatus(item.status) }]}>
                  {textoStatusPedido(item)}
                </Text>
              </View>

              <View style={{ marginVertical: 8 }}>
                {Array.isArray(listaItens) ? (
                  // Caso seja um ARRAY (Novo formato: [{nome: 'Pizza', preco: 10}])
                  // Preço alinhado à direita, igual um ticket de verdade — antes
                  // o nome sozinho à esquerda deixava a linha toda em branco.
                  listaItens.map((subItem: any, index: number) => {
                    const nomeExibicao = typeof subItem === 'object' && subItem !== null
                      ? (subItem.nome || subItem.nome_exibicao)
                      : String(subItem);
                    const precoItem = typeof subItem === 'object' && subItem !== null ? Number(subItem.preco) : NaN;

                    return (
                      <View key={index} style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 }}>
                        <Text style={[styles.itensPedido, { marginBottom: 0, flexShrink: 1, paddingRight: 8 }]}>
                          • {nomeExibicao}
                        </Text>
                        {!isNaN(precoItem) && (
                          <Text style={[styles.itensPedido, { marginBottom: 0 }]}>
                            R$ {precoItem.toFixed(2)}
                          </Text>
                        )}
                      </View>
                    );
                  })
                ) : (
                  // Caso seja uma STRING (Formato antigo: "1x Pizza, 2x Coca")
                  <Text style={styles.itensPedido}>
                    {typeof listaItens === 'string'
                      ? listaItens
                      : 'Itens em processamento...'}
                  </Text>
                )}
              </View>

              <View style={{ flexDirection: 'row', justifyContent: 'space-between', borderTopWidth: 1, borderTopColor: '#eee', paddingTop: 8 }}>
                <Text style={styles.totalPedido}>Total</Text>
                <Text style={styles.totalPedido}>
                  R$ {typeof valorExibicao === 'number' ? valorExibicao.toFixed(2) : valorExibicao}
                </Text>
              </View>

              {(() => {
                const r = restanteMsPedido(item, tempoEstimadoEntrega, tempoEstimadoRetirada, agora);
                if (!r) return null;
                if (r.restanteMs > 0) {
                  return (
                    <View style={{ marginTop: 8 }}>
                      <Text style={{ fontSize: 18, fontWeight: 'bold', color: BRAND_GREEN, fontVariant: ['tabular-nums'] }}>
                        ⏱️ {formatarMMSS(r.restanteMs)}
                      </Text>
                      <Text style={{ marginTop: 2, color: '#555', fontSize: 12 }}>
                        O pedido pode levar de 20 a 40 minutos.
                      </Text>
                    </View>
                  );
                }
                return (
                  <Text style={{ marginTop: 8, color: '#555', fontWeight: '600', fontSize: 12 }}>
                    ⏱️ Já passou do previsto, pode demorar mais um pouquinho — já estamos nisso!
                  </Text>
                );
              })()}

              {aguardandoPix && (
                <Text style={{ marginTop: 6, color: BRAND_GREEN, fontWeight: 'bold', fontSize: 12 }}>
                  ⚡ Toque para ver o código PIX
                </Text>
              )}
            </TouchableOpacity>
          );
        }}
        ListEmptyComponent={
          <View style={{ marginTop: 50, alignItems: 'center' }}>
            <Text style={{ color: '#999' }}>Você ainda não fez pedidos.</Text>
          </View>
        }
      />
    </View>
  );
};
// --- COMPONENTE SEÇÃO SACOLA (MEMORIZADO) ---
const SecaoSacola = ({
  carrinho, setCarrinho, nome, setNome, telefone, setTelefone, cpf,
  endereco, setEndereco, observacao = '', setObservacao, bairro, setBairro, bairrosEntrega = [], taxaEntrega = 0,
  metodoPagamento, setMetodoPagamento,
  tipoEntrega, setTipoEntrega,
  calcularTotal, carregandoLogin, setCarregandoLogin, insets, styles, usuarioId,
  setAbaAtiva, finalizarPedido,
  processarPagamentoAPI,
  setModalCartaoVisivel,
  setModalVisivel, setStatusPagamento,
  processarPagamentoPix,
  tecladoVisivel,
  cupom, setCupom, aplicarCupom, cupomAplicado,
  calcularSubtotal, calcularDesconto, corMarca = BRAND_GREEN,
  usarPontos, setUsarPontos, podeResgatar, pontosPerfil, calcularDescontoResgate, pontosResgatados = 0, pontosACreditar = 0,
  dicaResgatePontos = '',
  lojaFechada = false, horarioTexto = ''
}: SacolaProps) => {

  // Refs pra encadear "próximo" no teclado (Nome -> Telefone -> Endereço),
  // já que a área visível fica curta com o teclado aberto.
  const refTelefone = useRef<TextInput>(null);
  const refEndereco = useRef<TextInput>(null);

  // ESTADO LOCAL PARA OS DADOS DO CARTÃO
  const [dadosCartao, setDadosCartao] = useState({
    numero: '',
    validade: '',
    cvv: '',
    nomeTitular: '',
    cpf: ''
  });

  // Seletor de bairro (modal com busca) — lista pode ter dezenas de bairros,
  // então em vez de chips preenchendo a tela toda, mostra um campo tipo
  // dropdown que abre uma lista pesquisável.
  const [modalBairroVisivel, setModalBairroVisivel] = useState(false);
  const [buscaBairro, setBuscaBairro] = useState('');
  const bairrosFiltrados = bairrosEntrega.filter((b: string) =>
    b.toLowerCase().includes(buscaBairro.trim().toLowerCase())
  );

  // Agrupa itens iguais (mesmo produto adicionado várias vezes) numa única
  // linha com quantidade, em vez de repetir o card — muito comum o cliente
  // pedir "3x Pastel Chocolate" e antes isso virava 3 cards idênticos.
  const itensAgrupados = React.useMemo(() => {
    const grupos = new Map<string, { chave: string; nome: string; preco: number; itens: any[] }>();
    carrinho.forEach((item: any) => {
      const chave = String(item.id || item.nome_exibicao || item.nome);
      const existente = grupos.get(chave);
      if (existente) {
        existente.itens.push(item);
      } else {
        grupos.set(chave, {
          chave,
          nome: item.nome_exibicao || item.nome,
          preco: Number(item.preco) || 0,
          itens: [item]
        });
      }
    });
    return Array.from(grupos.values());
  }, [carrinho]);

  return (
    <>
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={{ flex: 1 }}
      keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top : 0}
    >
      {/* HEADER */}
      <View style={[{ paddingTop: insets.top }]}>
        <Text style={[styles.tituloSecao, { margin: 15 }]}>Minha Sacola 🛍️</Text>
      </View>

      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 15, paddingBottom: 220 }}
      >
        {/* LISTA DE ITENS (agrupados por produto) */}
        {itensAgrupados.map(grupo => {
          const qtd = grupo.itens.length;
          return (
            <View key={grupo.chave} style={styles.cardItemCarrinho}>
              <View style={{ flex: 1 }}>
                <Text style={styles.nomeItemCarrinho}>
                  {qtd > 1 ? `${qtd}x ` : ''}{grupo.nome}
                </Text>
                <Text style={styles.precoItemCarrinho}>R$ {(grupo.preco * qtd).toFixed(2)}</Text>
              </View>
              <View style={styles.stepperCarrinho}>
                <TouchableOpacity
                  onPress={() => {
                    const ultimoId = grupo.itens[grupo.itens.length - 1].id_carrinho;
                    setCarrinho(carrinho.filter(i => i.id_carrinho !== ultimoId));
                  }}
                  style={styles.btnStepper}
                >
                  <Text style={styles.btnStepperTxt}>−</Text>
                </TouchableOpacity>
                <Text style={styles.qtdStepper}>{qtd}</Text>
                <TouchableOpacity
                  onPress={() => {
                    const clone = {
                      ...grupo.itens[0],
                      id_carrinho: Math.random().toString(36).slice(2, 9) + Date.now()
                    };
                    setCarrinho([...carrinho, clone]);
                  }}
                  style={styles.btnStepper}
                >
                  <Text style={styles.btnStepperTxt}>+</Text>
                </TouchableOpacity>
              </View>
            </View>
          );
        })}

        {carrinho.length === 0 && (
          <View style={{ alignItems: 'center', paddingTop: 60, paddingHorizontal: 30 }}>
            <Text style={{ fontSize: 48, marginBottom: 12 }}>🛍️</Text>
            <Text style={{ fontSize: 17, fontWeight: 'bold', color: '#2d3436', marginBottom: 6 }}>
              Sua sacola está vazia
            </Text>
            <Text style={{ fontSize: 14, color: '#888', textAlign: 'center', marginBottom: 24 }}>
              Que tal dar uma olhada no cardápio e escolher algo gostoso?
            </Text>
            <TouchableOpacity
              onPress={() => setAbaAtiva('home')}
              style={{ backgroundColor: corMarca, paddingHorizontal: 24, paddingVertical: 12, borderRadius: 10 }}
            >
              <Text style={{ color: '#fff', fontWeight: 'bold' }}>Ver cardápio</Text>
            </TouchableOpacity>
          </View>
        )}

        {carrinho.length > 0 && (
          <View style={styles.secaoCheckout}>
            <Text style={styles.tituloCheckout}>Confirme seus Dados</Text>

            <Text style={styles.labelInput}>Seu Nome</Text>
            <TextInput
              style={styles.inputCheckout}
              value={nome}
              onChangeText={setNome}
              placeholder="Nome do cliente"
              returnKeyType="next"
              onSubmitEditing={() => refTelefone.current?.focus()}
              blurOnSubmit={false}
            />

            <Text style={styles.labelInput}>Telefone</Text>
            <TextInput
              ref={refTelefone}
              style={styles.inputCheckout}
              value={telefone}
              onChangeText={setTelefone}
              keyboardType="phone-pad"
              placeholder="(00) 00000-0000"
              returnKeyType={tipoEntrega === 'entrega' ? 'next' : 'done'}
              onSubmitEditing={() => { if (tipoEntrega === 'entrega') refEndereco.current?.focus(); }}
              blurOnSubmit={tipoEntrega !== 'entrega'}
            />

            {/* TIPO DE PEDIDO: RETIRADA x ENTREGA */}
            <Text style={[styles.tituloCheckout, { marginTop: 20 }]}>Tipo de pedido</Text>
            <View style={styles.gridPagamento}>
              {['entrega', 'retirada'].map(tipo => (
                <TouchableOpacity
                  key={tipo}
                  style={[styles.btnPagamento, tipoEntrega === tipo && styles.btnPagamentoAtivo]}
                  onPress={() => setTipoEntrega(tipo)}
                >
                  <Text style={[styles.txtPagamento, tipoEntrega === tipo && styles.txtPagamentoAtivo]}>
                    {tipo === 'entrega' ? '🛵 Entrega' : '🏪 Retirada'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            {tipoEntrega === 'entrega' && (
              <>
                {bairrosEntrega.length > 0 && (
                  <>
                    <Text style={[styles.labelInput, { marginTop: 16 }]}>Bairro</Text>
                    <TouchableOpacity
                      onPress={() => { setBuscaBairro(''); setModalBairroVisivel(true); }}
                      style={[styles.inputCheckout, { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }]}
                    >
                      <Text style={{ color: bairro ? '#2d3436' : '#999', fontSize: 15 }}>
                        {bairro || 'Selecione o bairro'}
                      </Text>
                      <Text style={{ color: '#999' }}>▾</Text>
                    </TouchableOpacity>
                    {taxaEntrega > 0 && (
                      <Text style={{ fontSize: 12, color: '#888', marginTop: 6 }}>
                        Taxa de entrega: R$ {taxaEntrega.toFixed(2)}
                      </Text>
                    )}
                  </>
                )}
                <Text style={[styles.labelInput, { marginTop: 16 }]}>Rua e número</Text>
                <TextInput
                  ref={refEndereco}
                  style={[styles.inputCheckout, { height: 60 }]}
                  value={endereco}
                  onChangeText={setEndereco}
                  multiline
                  placeholder="Rua, número, complemento..."
                />
              </>
            )}

            {/* OBSERVAÇÕES DO PEDIDO (vale para entrega e retirada) */}
            <Text style={[styles.labelInput, { marginTop: 16 }]}>Observações (opcional)</Text>
            <TextInput
              style={[styles.inputCheckout, { height: 60 }]}
              value={observacao}
              onChangeText={(t: string) => setObservacao && setObservacao(t)}
              multiline
              maxLength={200}
              placeholder="Ex: fritos na hora, sem cebola, troco pra R$ 100..."
            />

            {/* SELEÇÃO DE PAGAMENTO */}
            <Text style={[styles.tituloCheckout, { marginTop: 20 }]}>Pagamento</Text>
            <View style={styles.gridPagamento}>
              {['entrega', 'pix', 'cartao'].map(tipo => (
                <TouchableOpacity
                  key={tipo}
                  style={[styles.btnPagamento, metodoPagamento === tipo && styles.btnPagamentoAtivo]}
                  onPress={() => setMetodoPagamento(tipo)}
                >
                  <Text style={[styles.txtPagamento, metodoPagamento === tipo && styles.txtPagamentoAtivo]}>
                    {tipo === 'entrega'
                      ? (tipoEntrega === 'retirada' ? '💵 Na retirada' : '💵 Dinheiro')
                      : tipo === 'pix' ? '⚡ PIX' : '💳 Cartão'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            {/* CUPOM DE DESCONTO */}
            <Text style={[styles.tituloCheckout, { marginTop: 20 }]}>Cupom de desconto</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput
                style={[styles.inputCheckout, { flex: 1, textTransform: 'uppercase' }]}
                value={cupom}
                onChangeText={setCupom}
                autoCapitalize="characters"
                placeholder="Digite o código"
                editable={!cupomAplicado}
              />
              <TouchableOpacity
                onPress={aplicarCupom}
                style={{ backgroundColor: corMarca, paddingHorizontal: 18, borderRadius: 8, justifyContent: 'center' }}
              >
                <Text style={{ color: '#fff', fontWeight: 'bold' }}>{cupomAplicado ? '✓' : 'Aplicar'}</Text>
              </TouchableOpacity>
            </View>
            {cupomAplicado && (
              <Text style={{ color: BRAND_GREEN, marginTop: 6, fontWeight: '600' }}>
                Cupom {cupomAplicado.codigo} aplicado!
              </Text>
            )}

            {/* RESGATE DE PONTOS (fidelidade) */}
            {podeResgatar && (
              <TouchableOpacity
                onPress={() => setUsarPontos && setUsarPontos(!usarPontos)}
                style={{
                  marginTop: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                  padding: 12, borderWidth: 1, borderColor: usarPontos ? BRAND_GREEN : '#ddd',
                  borderRadius: 8, backgroundColor: usarPontos ? '#eafaf1' : '#fff'
                }}
              >
                <Text style={{ fontWeight: '600', color: '#2d3436' }}>⭐ Usar meus {pontosPerfil} pontos</Text>
                <Text style={{ fontWeight: 'bold', color: usarPontos ? BRAND_GREEN : '#999' }}>
                  {usarPontos ? 'Ativado ✓' : 'Ativar'}
                </Text>
              </TouchableOpacity>
            )}
            {!podeResgatar && !!dicaResgatePontos && (
              <View style={{
                marginTop: 16, padding: 12, borderWidth: 1, borderColor: '#eee',
                borderRadius: 8, backgroundColor: '#fafafa'
              }}>
                <Text style={{ fontSize: 13, color: '#888' }}>⭐ {dicaResgatePontos}</Text>
              </View>
            )}
          </View>
        )}
      </ScrollView>

      {/* RESUMO FIXO COM BOTÃO DINÂMICO */}
      {carrinho.length > 0 && (
        <View style={[
          styles.resumoPedido,
          {
            // Com o teclado aberto o espaço na tela é curto — corta o respiro
            // extra da área segura (ele não é necessário, o teclado já ocupa
            // essa faixa) pra sobrar mais altura pra edição dos campos.
            paddingTop: tecladoVisivel ? 8 : 15,
            paddingBottom: tecladoVisivel ? 8 : (insets.bottom > 0 ? insets.bottom : 10)
          }
        ]}>
          {/* Com o teclado aberto, esconde o detalhamento (desconto/pontos/taxa)
              pra sobrar mais tela pro campo que o cliente está digitando —
              ele volta a aparecer assim que o teclado fecha. */}
          {!tecladoVisivel && cupomAplicado && calcularDesconto && calcularDesconto() > 0 && (
            <View style={[styles.linhaTotal, { marginBottom: 4 }]}>
              <Text style={{ fontSize: 14, color: BRAND_GREEN }}>Desconto ({cupomAplicado.codigo})</Text>
              <Text style={{ fontSize: 14, color: BRAND_GREEN, fontWeight: '600' }}>
                - R$ {calcularDesconto().toFixed(2)}
              </Text>
            </View>
          )}
          {!tecladoVisivel && usarPontos && calcularDescontoResgate && calcularDescontoResgate() > 0 && (
            <View style={[styles.linhaTotal, { marginBottom: 4 }]}>
              <Text style={{ fontSize: 14, color: BRAND_GREEN }}>Pontos resgatados ({pontosResgatados})</Text>
              <Text style={{ fontSize: 14, color: BRAND_GREEN, fontWeight: '600' }}>
                - R$ {calcularDescontoResgate().toFixed(2)}
              </Text>
            </View>
          )}
          {!tecladoVisivel && tipoEntrega === 'entrega' && taxaEntrega > 0 && (
            <View style={[styles.linhaTotal, { marginBottom: 4 }]}>
              <Text style={{ fontSize: 14, color: '#888' }}>Taxa de entrega</Text>
              <Text style={{ fontSize: 14, color: '#888', fontWeight: '600' }}>
                + R$ {taxaEntrega.toFixed(2)}
              </Text>
            </View>
          )}
          <View style={[styles.linhaTotal, tecladoVisivel && { marginBottom: 8 }]}>
            <Text style={{ fontSize: tecladoVisivel ? 14 : 16 }}>Total do pedido</Text>
            <Text style={{ fontSize: tecladoVisivel ? 18 : 22, fontWeight: 'bold', color: '#2d3436' }}>
              R$ {calcularTotal()}
            </Text>
          </View>

          <TouchableOpacity
              style={[
                styles.btnFinalizarPedido,
                {
                  backgroundColor: metodoPagamento === 'cartao' ? '#197ddb' : corMarca,
                  // 🔥 REMOVA ou reduza drasticamente o marginBottom
                  marginBottom: 0,
                  height: tecladoVisivel ? 44 : 55
                }
              ]}
              disabled={carregandoLogin || lojaFechada}
              onPress={() => {
                if (lojaFechada) {
                  showAlert(
                    'Estamos fechados',
                    `No momento não estamos recebendo pedidos.${horarioTexto ? `\n\n${horarioTexto}` : ''}`
                  );
                  return;
                }
                if (tipoEntrega === 'entrega' && bairrosEntrega.length > 0 && !bairro) {
                  showAlert('Bairro', 'Selecione o bairro da entrega.');
                  return;
                }
                if (metodoPagamento === 'cartao') {
                  setModalCartaoVisivel(true);
                } else if (metodoPagamento === 'pix') {
                  processarPagamentoPix();
                } else {
                  // Sem essa trava, um segundo toque antes do Firestore responder
                  // (rede lenta, usuário impaciente) gravava um pedido duplicado —
                  // cartão e PIX já ficavam protegidos por carregandoLogin, só esse
                  // caminho (dinheiro/entrega) chamava finalizarPedido sem desabilitar
                  // o botão enquanto processava.
                  setCarregandoLogin(true);
                  finalizarPedido({ carrinho, usuarioId, nome, telefone, cpf, endereco, observacao, bairro, taxaEntrega, metodoPagamento, tipoEntrega, calcularTotal, setCarrinho, setAbaAtiva, setModalVisivel, setStatusPagamento, pontosResgatados,
                    descontoCupom: calcularDesconto ? calcularDesconto() : 0,
                    descontoPontos: calcularDescontoResgate ? calcularDescontoResgate() : 0,
                    cupomCodigo: cupomAplicado?.codigo || null,
                    pontosACreditar })
                    .finally(() => setCarregandoLogin(false));
                }
              }}
            >
              {carregandoLogin ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.btnFinalizarTxt}>
                  {metodoPagamento === 'cartao' ? 'Confirmar e Pagar Agora' :
                    metodoPagamento === 'pix' ? 'Gerar Código PIX' : 'Finalizar Pedido'}
                </Text>
              )}
            </TouchableOpacity>
        </View>
      )}
    </KeyboardAvoidingView>

      <Modal
        visible={modalBairroVisivel}
        transparent={true}
        animationType="slide"
        onRequestClose={() => setModalBairroVisivel(false)}
      >
        <View style={styles.overlayModal}>
          <View style={[styles.cardModal, { maxHeight: '75%', padding: 16 }]}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <Text style={styles.tituloCheckout}>Selecione o bairro</Text>
              <TouchableOpacity onPress={() => setModalBairroVisivel(false)}>
                <Text style={{ fontSize: 16, fontWeight: 'bold', color: '#2d3436' }}>✕</Text>
              </TouchableOpacity>
            </View>
            <TextInput
              style={styles.inputCheckout}
              value={buscaBairro}
              onChangeText={setBuscaBairro}
              placeholder="Buscar bairro..."
              autoFocus
            />
            <FlatList
              data={bairrosFiltrados}
              keyExtractor={(item) => item}
              style={{ marginTop: 8 }}
              keyboardShouldPersistTaps="handled"
              ListEmptyComponent={
                <Text style={{ color: '#999', textAlign: 'center', padding: 16 }}>Nenhum bairro encontrado.</Text>
              }
              renderItem={({ item }) => (
                <TouchableOpacity
                  onPress={() => { setBairro(item); setModalBairroVisivel(false); }}
                  style={{
                    paddingVertical: 12, paddingHorizontal: 4,
                    borderBottomWidth: 1, borderBottomColor: '#eee',
                    backgroundColor: bairro === item ? '#f5f5f5' : 'transparent'
                  }}
                >
                  <Text style={{ fontSize: 15, color: bairro === item ? corMarca : '#2d3436', fontWeight: bairro === item ? '700' : '400' }}>
                    {item}
                  </Text>
                </TouchableOpacity>
              )}
            />
          </View>
        </View>
      </Modal>
    </>
  );
};
interface HomeProps {
  produtosFiltrados: any[];
  nome: string;
  busca: string;
  setBusca: (t: string) => void;
  executarBusca: () => void;
  adicionarAoCarrinho: (p: any) => void;
  insets: any;
  styles: any;
  pontosPorReal?: number;
  fidelidadeAtiva?: boolean;
  nomeApp?: string;
  corMarca?: string;
  categorias?: string[];
  categoriaAtiva?: string;
  setCategoriaAtiva?: (c: string) => void;
  usaLogotipo?: boolean;
  logoUrl?: string;
  estiloFonteMarca?: any;
  tamanhoFonteMarca?: number;
  bannerAtivo?: boolean;
  bannerTexto?: string;
  bannerCor?: string;
  destaques?: any[];
  promocoes?: any[];
  heroUrl?: string;
  corFundo?: string;
  colunasVitrine?: number;
  tamanhoImagemVitrine?: string;
  lojaFechada?: boolean;
  horarioTexto?: string;
}

// --- COMPONENTE DE IMAGEM COM FALLBACK ---
// cachePolicy="memory-disk": evita rebaixar da rede fotos já vistas ao trocar
// de categoria/voltar pra "Todos" — crítico em Android, que não cacheia em
// disco por padrão como o Image nativo faz no iOS.
const ProdutoImagem = React.memo(({ uri, style }: { uri?: string; style: any }) => {
  const [erro, setErro] = React.useState(false);
  const temUri = uri && uri.trim() !== '' && !erro;
  if (temUri) {
    return (
      <Image
        source={{ uri }}
        style={style}
        cachePolicy="memory-disk"
        transition={150}
        onError={() => setErro(true)}
      />
    );
  }
  return (
    <View style={[style, { backgroundColor: '#f0f0f0', justifyContent: 'center', alignItems: 'center' }]}>
      <Text style={{ fontSize: 32 }}>🍕</Text>
    </View>
  );
});
ProdutoImagem.displayName = 'ProdutoImagem';

// Tamanhos de imagem configuráveis no GestorChef (Marketing & App → Layout da vitrine)
const IMG_TAMANHO_LISTA: Record<string, number> = { pequena: 64, media: 88, grande: 120 };
const IMG_TAMANHO_GRADE: Record<string, number> = { pequena: 90, media: 130, grande: 170 };
// Largura do card por quantidade de itens por linha (grade)
const COL_LARGURA: Record<number, string> = { 2: '48%', 3: '31%', 4: '23%' };

// Proporção do card do carrossel de promoções (16:10, a recomendação de
// imagem no dashboard) — a largura/altura em pixel são calculadas dentro do
// componente com useWindowDimensions (ver larguraBanner), não aqui: um
// const de módulo com Dimensions.get('window') fica congelado no valor de
// quando o JS carregou — no computador (moldura central de 480px), isso
// travava no tamanho da janela inteira do navegador, não da moldura.
const PROPORCAO_CARD_PROMOCAO = 1.6;

// --- CARTÃO DE PRODUTO (usado na lista de resultados e nas vitrines de destaque) ---
// React.memo + onAbrir/onAdicionar recebendo o item (em vez de closures novas por
// render no chamador) — evita re-render de todos os cards a cada troca de categoria.
const CartaoProduto = React.memo(({ item, styles, corMarca, pontos, onAbrir, onAdicionar, colunas = 1, tamanhoImagem = 'media' }: {
  item: any; styles: any; corMarca: string; pontos: number; onAbrir: (item: any) => void; onAdicionar: (item: any) => void;
  colunas?: number; tamanhoImagem?: string;
}) => {
  const abrir = () => onAbrir(item);
  const adicionar = () => onAdicionar(item);

  if (colunas > 1) {
    const altura = IMG_TAMANHO_GRADE[tamanhoImagem] || IMG_TAMANHO_GRADE.media;
    const largura = COL_LARGURA[colunas] || COL_LARGURA[2];
    return (
      <TouchableOpacity activeOpacity={0.85} style={[styles.cardGrade, { width: largura }]} onPress={abrir}>
        <ProdutoImagem uri={item.imagem_url} style={[styles.fotoGrade, { height: altura }]} />
        <Text style={styles.nomeGrade} numberOfLines={1}>{item.nome_exibicao || item.nome}</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 }}>
          <Text style={styles.precoGrade}>R$ {Number(item.preco).toFixed(2)}</Text>
          <TouchableOpacity style={[styles.btnAdicionarGrade, { borderColor: corMarca }]} onPress={adicionar}>
            <Text style={[styles.btnAdicionarTxt, { color: corMarca, fontSize: 15 }]}>+</Text>
          </TouchableOpacity>
        </View>
        {pontos > 0 && (
          <View style={[styles.seloPontos, { marginTop: 4, alignSelf: 'flex-start' }]}>
            <Text style={styles.seloPontosTxt}>⭐ Ganhe pontos</Text>
          </View>
        )}
      </TouchableOpacity>
    );
  }

  const tamanho = IMG_TAMANHO_LISTA[tamanhoImagem] || IMG_TAMANHO_LISTA.media;
  return (
    <TouchableOpacity activeOpacity={0.85} style={styles.cardProdutoHorizontal} onPress={abrir}>
      <ProdutoImagem uri={item.imagem_url} style={[styles.fotoProdutoEsquerda, { width: tamanho, height: tamanho }]} />
      <View style={styles.infoProduto}>
        <Text style={styles.nomeProduto}>{item.nome_exibicao || item.nome}</Text>
        <Text style={styles.descricaoProduto} numberOfLines={2}>
          {item.descricao || item.ingredientes}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 5, flexWrap: 'wrap', gap: 6 }}>
          <Text style={styles.precoProduto}>R$ {Number(item.preco).toFixed(2)}</Text>
          {pontos > 0 && (
            <View style={styles.seloPontos}>
              <Text style={styles.seloPontosTxt}>⭐ Ganhe pontos</Text>
            </View>
          )}
        </View>
      </View>
      <TouchableOpacity style={[styles.btnAdicionar, { borderColor: corMarca }]} onPress={adicionar}>
        <Text style={[styles.btnAdicionarTxt, { color: corMarca }]}>+</Text>
      </TouchableOpacity>
    </TouchableOpacity>
  );
});
CartaoProduto.displayName = 'CartaoProduto';

// --- COMPONENTE SEÇÃO HOME ---
const SecaoHome = React.memo(({
  produtosFiltrados, nome, busca, setBusca,
  executarBusca, adicionarAoCarrinho, insets, styles,
  pontosPorReal = 0, fidelidadeAtiva = true,
  nomeApp = BRAND_NAME, corMarca = BRAND_GREEN,
  categorias = ['Todos'], categoriaAtiva = 'Todos', setCategoriaAtiva,
  usaLogotipo = false, logoUrl, estiloFonteMarca = FONT_STYLE_MAP.italico, tamanhoFonteMarca = FONT_SIZE_MAP.grande,
  bannerAtivo = true, bannerTexto = 'Peça agora e ganhe pontos de fidelidade!', bannerCor = '#0f3d1e',
  destaques = [], promocoes = [], heroUrl, corFundo = '#ffffff',
  colunasVitrine = 1, tamanhoImagemVitrine = 'media',
  lojaFechada = false, horarioTexto = ''
}: HomeProps) => {
  const [produtoDetalhe, setProdutoDetalhe] = useState<any>(null);
  const [qtdDetalhe, setQtdDetalhe] = useState(1);
  // Largura do banner em pixels — width:'100%'/onLayout não bastavam: no
  // computador (tela larga com a moldura central de 480px), a medição vinha
  // com a largura da JANELA inteira, não da moldura, então a imagem renderizava
  // gigante. useWindowDimensions + o mesmo teto de 480px da moldura garante
  // que sempre bate com o espaço realmente visível, em qualquer tela.
  const { width: larguraJanela } = useWindowDimensions();
  const larguraBanner = Math.min(larguraJanela, LARGURA_MAX_WEB);
  const larguraCardPromocao = larguraBanner - 45;
  const alturaCardPromocao = Math.round(larguraCardPromocao / PROPORCAO_CARD_PROMOCAO);

  const abrirDetalhe = useCallback((item: any) => {
    setQtdDetalhe(1);
    setProdutoDetalhe(item);
  }, []);

  const calcularPontosItem = useCallback((item: any) => {
    if (fidelidadeAtiva === false) return 0;
    const temPontosProprios = item.pontos_fidelidade !== undefined && item.pontos_fidelidade !== null;
    return temPontosProprios
      ? Number(item.pontos_fidelidade) || 0
      : Math.floor((Number(item.preco) || 0) * pontosPorReal);
  }, [fidelidadeAtiva, pontosPorReal]);

  // Identidade estável pro renderItem da FlatList: evita recriar a função (e o
  // efeito cascata de perder o React.memo dos cards) a cada troca de categoria.
  const renderCartaoProduto = useCallback(({ item }: { item: any }) => (
    <CartaoProduto
      item={item}
      styles={styles}
      corMarca={corMarca}
      pontos={calcularPontosItem(item)}
      onAbrir={abrirDetalhe}
      onAdicionar={adicionarAoCarrinho}
      colunas={colunasVitrine}
      tamanhoImagem={tamanhoImagemVitrine}
    />
  ), [styles, corMarca, calcularPontosItem, abrirDetalhe, adicionarAoCarrinho, colunasVitrine, tamanhoImagemVitrine]);

  const mostrarVitrine = busca.trim() === '' && categoriaAtiva === 'Todos';

  return (
    <>
    <FlatList
      key={colunasVitrine}
      numColumns={colunasVitrine}
      columnWrapperStyle={colunasVitrine > 1 ? { justifyContent: 'space-between', paddingHorizontal: 10 } : undefined}
      style={{ flex: 1, backgroundColor: corFundo }}
      data={mostrarVitrine ? [] : produtosFiltrados}
      keyExtractor={(item) => item.id}
      ListHeaderComponent={
        <View>
          {/* ÁREA COLORIDA DO HEADER */}
          <View style={[styles.topoHome, { backgroundColor: corMarca, paddingTop: insets.top > 0 ? insets.top : 20 }]}>
            {/* Aviso de loja fechada (horário de funcionamento) — tem prioridade sobre o banner promocional */}
            {lojaFechada && (
              <View style={{ backgroundColor: '#c0392b', paddingVertical: 8, paddingHorizontal: 14 }}>
                <Text style={{ color: '#fff', fontWeight: 'bold', textAlign: 'center' }}>
                  Estamos fechados no momento
                </Text>
                {!!horarioTexto && (
                  <Text style={{ color: '#fff', textAlign: 'center', marginTop: 2 }}>{horarioTexto}</Text>
                )}
              </View>
            )}

            {/* Banner Promo */}
            {bannerAtivo && !!bannerTexto && (
              <View style={[styles.promoBanner, { backgroundColor: bannerCor }]}>
                <Text style={styles.promoBannerTxt}>{bannerTexto}</Text>
              </View>
            )}

            {/* Logo centralizada + saudação logo abaixo */}
            <View style={[styles.headerHome, { backgroundColor: corMarca }]}>
              {usaLogotipo && logoUrl ? (
                <Image source={{ uri: logoUrl }} style={styles.marcaLogoHeader} contentFit="contain" />
              ) : (
                <Text style={[styles.logoTexto, estiloFonteMarca, { fontSize: tamanhoFonteMarca }]}>{nomeApp}</Text>
              )}
              <Text style={styles.saudacao}>Olá, {nome.split(' ')[0] || 'Cliente'}! 👋</Text>
            </View>

            {/* Search Bar (branca sobre verde) */}
            <View style={styles.searchContainer}>
              <View style={styles.searchBarInterna}>
                <Text style={{ fontSize: 18, marginLeft: 14, marginRight: 8, color: '#999' }}>🔍</Text>
                <TextInput
                  placeholder="Pesquisar no cardápio..."
                  placeholderTextColor="#aaa"
                  style={{ flex: 1, height: 45, fontSize: 15, color: '#2d3436' }}
                  value={busca}
                  onChangeText={setBusca}
                  onSubmitEditing={executarBusca}
                  returnKeyType="search"
                  clearButtonMode="while-editing"
                />
              </View>
            </View>
          </View>

          {/* Chips de categoria */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipsContainer}
          >
            {categorias.map(cat => {
              const ativo = cat === categoriaAtiva;
              return (
                <TouchableOpacity
                  key={cat}
                  style={[styles.chip, ativo && { backgroundColor: corMarca, borderColor: corMarca }]}
                  onPress={() => setCategoriaAtiva && setCategoriaAtiva(cat)}
                >
                  <Text style={[styles.chipTxt, ativo && { color: '#fff' }]}>{cat === 'Todos' ? 'Início' : cat}</Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          {/* Banner principal (imagem) — primeiro bloco da vitrine. Some quando
              há promoção ativa: só um dos dois aparece por vez. */}
          {mostrarVitrine && promocoes.length === 0 && !!heroUrl && (
            <View style={styles.heroBannerCaixa}>
              <Image
                source={{ uri: heroUrl }}
                style={{ width: larguraBanner, height: 190 }}
                contentFit="cover"
                cachePolicy="memory-disk"
                transition={150}
              />
            </View>
          )}

          {/* Promoções (carrossel) — quando existe pelo menos uma ativa, toma o
              lugar do banner principal (não dos destaques, que continuam
              aparecendo normalmente logo abaixo). Cards quase full-bleed
              (só um respiro pra "espiar" o próximo) pra artes desenhadas na
              proporção recomendada (16:10) não cortarem feio. */}
          {mostrarVitrine && promocoes.length > 0 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              decelerationRate="fast"
              snapToInterval={larguraCardPromocao + 12}
              contentContainerStyle={{ paddingHorizontal: 15, paddingTop: 10, gap: 12 }}
            >
              {promocoes.map((promo: any) => (
                <View key={promo.id} style={[styles.cardPromocao, { width: larguraCardPromocao }]}>
                  {!!promo.imagemUrl && (
                    <Image source={{ uri: promo.imagemUrl }} style={[styles.fotoPromocao, { height: alturaCardPromocao }]} contentFit="cover" />
                  )}
                  <View style={styles.infoPromocao}>
                    <Text style={styles.tituloPromocao} numberOfLines={1}>{promo.titulo}</Text>
                    {!!promo.descricao && (
                      <Text style={styles.descricaoPromocao} numberOfLines={2}>{promo.descricao}</Text>
                    )}
                  </View>
                </View>
              ))}
            </ScrollView>
          )}

          {/* Vitrines de Destaques (Topo / Meio / Fundo) — só na home, sem busca/filtro.
              Fazem parte da interface inicial e continuam visíveis mesmo com
              promoção ativa (só o banner principal é substituído). */}
          {mostrarVitrine && destaques.map((grupo: any) => (
            <View key={grupo.chave}>
              <View style={[styles.faixaDestaque, { backgroundColor: grupo.cor || corMarca }]}>
                <Text style={styles.faixaDestaqueTxt}>{grupo.titulo}</Text>
              </View>
              <View style={colunasVitrine > 1
                ? { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', paddingHorizontal: 10, paddingTop: 10 }
                : { paddingTop: 10 }
              }>
                {grupo.produtos.map((p: any) => (
                  <CartaoProduto
                    key={p.id}
                    item={p}
                    styles={styles}
                    corMarca={corMarca}
                    pontos={calcularPontosItem(p)}
                    onAbrir={setProdutoDetalhe}
                    onAdicionar={adicionarAoCarrinho}
                    colunas={colunasVitrine}
                    tamanhoImagem={tamanhoImagemVitrine}
                  />
                ))}
              </View>
            </View>
          ))}

          {/* Título da seção — só aparece ao buscar ou filtrar por categoria */}
          {!mostrarVitrine && (
            <Text style={styles.secaoTitulo}>
              {busca.trim() !== '' ? `Resultados para "${busca}"` : categoriaAtiva}
            </Text>
          )}
        </View>
      }
      renderItem={renderCartaoProduto}
      contentContainerStyle={{ paddingBottom: 20, flexGrow: 1 }}
      removeClippedSubviews={true}
      initialNumToRender={8}
      maxToRenderPerBatch={8}
      windowSize={7}
    />

    <Modal
      visible={!!produtoDetalhe}
      transparent={true}
      animationType="slide"
      onRequestClose={() => setProdutoDetalhe(null)}
    >
      <View style={styles.overlayModal}>
        <View style={[styles.cardModal, { padding: 0, overflow: 'hidden' }]}>
          {produtoDetalhe && (
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{ paddingBottom: 20 + (insets.bottom > 0 ? insets.bottom : 12) }}
            >
              <View>
                <ProdutoImagem uri={produtoDetalhe.imagem_url} style={styles.fotoDetalheProduto} />
                <TouchableOpacity
                  style={styles.btnFecharDetalhe}
                  onPress={() => setProdutoDetalhe(null)}
                >
                  <Text style={{ fontSize: 16, fontWeight: 'bold', color: '#2d3436' }}>✕</Text>
                </TouchableOpacity>
              </View>

              <View style={{ padding: 20 }}>
                <Text style={styles.nomeDetalheProduto}>
                  {produtoDetalhe.nome_exibicao || produtoDetalhe.nome}
                </Text>

                <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
                  <Text style={[styles.precoProduto, { fontSize: 20 }]}>
                    R$ {Number(produtoDetalhe.preco).toFixed(2)}
                  </Text>
                  {(() => {
                    const ptsItem = calcularPontosItem(produtoDetalhe);
                    if (ptsItem <= 0) return null;
                    return (
                      <View style={styles.seloPontos}>
                        <Text style={styles.seloPontosTxt}>⭐ Ganhe pontos</Text>
                      </View>
                    );
                  })()}
                </View>

                <Text style={styles.descricaoDetalheProduto}>
                  {produtoDetalhe.descricao || produtoDetalhe.ingredientes || 'Sem descrição cadastrada.'}
                </Text>

                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', marginTop: 20 }}>
                  <View style={[styles.stepperCarrinho, { gap: 14 }]}>
                    <TouchableOpacity
                      onPress={() => setQtdDetalhe(q => Math.max(1, q - 1))}
                      style={styles.btnStepper}
                    >
                      <Text style={styles.btnStepperTxt}>−</Text>
                    </TouchableOpacity>
                    <Text style={[styles.qtdStepper, { fontSize: 18 }]}>{qtdDetalhe}</Text>
                    <TouchableOpacity
                      onPress={() => setQtdDetalhe(q => q + 1)}
                      style={styles.btnStepper}
                    >
                      <Text style={styles.btnStepperTxt}>+</Text>
                    </TouchableOpacity>
                  </View>
                </View>

                <TouchableOpacity
                  style={[styles.btnCadastroLargo, { backgroundColor: corMarca, marginTop: 15 }]}
                  onPress={() => {
                    for (let i = 0; i < qtdDetalhe; i++) adicionarAoCarrinho(produtoDetalhe);
                    setProdutoDetalhe(null);
                  }}
                >
                  <Text style={styles.btnTxtBranco}>
                    Adicionar à sacola{qtdDetalhe > 1 ? ` · R$ ${(Number(produtoDetalhe.preco) * qtdDetalhe).toFixed(2)}` : ''}
                  </Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
    </>
  );
});
SecaoHome.displayName = 'SecaoHome';
interface PerfilProps {
  nome: string;
  telefone: string;
  usuarioId?: string;
  styles: any;
  onSair: () => void;
  setNome: (nome: string) => void;
  setTelefone: (tel: string) => void;
}

const URL_POLITICA_PRIVACIDADE = clientConfig.urlPoliticaPrivacidade;

const SecaoPerfil = ({ nome, telefone, endereco, usuarioId, onSair, onExcluirConta, setNome, setTelefone, cpf, setCpf, pontosPerfil, valorPorPonto = 0, corMarca = BRAND_GREEN }: any) => {
  const [editando, setEditando] = useState(false);
  const [novoNome, setNovoNome] = useState(nome);
  const [novoTelefone, setNovoTelefone] = useState(telefone);
  const [novoCpf, setNovoCpf] = useState(cpf);

  // Sincroniza os campos se o nome mudar no banco de dados
  useEffect(() => {
    setNovoNome(nome);
    setNovoTelefone(telefone);
    setNovoCpf(cpf);
  }, [nome, telefone, cpf]);

  // Função para formatar enquanto digita
  const formatarTelefone = (txt: string) => {
    let num = txt.replace(/\D/g, '');

    // Evita erro se o usuário apagar tudo
    if (!num) return '';

    // Formato (11) 99999-9999
    if (num.length > 10) {
      return num.replace(/(\d{2})(\d{5})(\d{4})/, '($1) $2-$3');
    }
    // Formato (11) 9999-9999 (Fixo)
    else if (num.length > 6) {
      return num.replace(/(\d{2})(\d{4})/, '($1) $2');
    }

    return txt;
  };

  const salvarDadosLocalmente = async (dados: any) => {
    try {
      await storageSet('dados_usuario', JSON.stringify(dados));
    } catch (e) {
      console.error("Erro ao salvar cache local", e);
    }
  };

  // Remove os dados (usado no Sair da Conta)

  const salvarAlteracoes = async () => {
    try {
      let numeroLimpo = novoTelefone.replace(/\D/g, '');
      if (numeroLimpo.length > 0 && !numeroLimpo.startsWith('55')) {
        numeroLimpo = '55' + numeroLimpo;
      }

      // 1. Atualiza no Firebase (Coleção usuários_app)
      await db.collection('usuarios_app').doc(usuarioId).update({
        nome: novoNome,
        telefone: numeroLimpo,
        cpf: novoCpf // <--- Salvando no banco
      });

      // 2. Atualiza no Cache Local (IMPORTANTE PARA O CPF APARECER)
      const novosDados = {
        nome: novoNome,
        telefone: numeroLimpo,
        endereco: endereco,
        cpf: novoCpf // <--- ADICIONE ESTA LINHA AQUI
      };

      await storageSet('dados_usuario', JSON.stringify(novosDados));

      // 3. Atualiza os estados globais para refletir na UI imediatamente
      setNome(novoNome);
      setTelefone(numeroLimpo);
      setCpf(novoCpf); // <--- Isso faz o CPF aparecer na tela na hora
      setEditando(false);

      alert("Cadastro atualizado com sucesso! ✅");
    } catch (error) {
      console.error(error);
      alert("Erro ao salvar.");
    }
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={{ flex: 1 }}
    >
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, justifyContent: 'center' }}
      style={{ flex: 1, backgroundColor: '#f8f9fa' }}
    >
      <View style={[styles.containerPerfil, { paddingVertical: 40 }]}>

        {/* 1. CARTÃO FIDELIDADE NO TOPO DO BLOCO CENTRAL */}
        <View style={styles.containerFidelidade}>
          <View style={[styles.cartaoFidelidade, { borderColor: corMarca }]}>
            <View style={styles.cartaoBrilho} pointerEvents="none" />
            <View style={styles.cartaoTopo}>
              <Text style={styles.cartaoTitulo}>CARTÃO FIDELIDADE</Text>
              <View style={[styles.cartaoChip, { backgroundColor: corMarca }]}>
                <Text style={styles.cartaoChipTxt}>⭐</Text>
              </View>
            </View>
            <View style={styles.cartaoConteudo}>
              <Text style={styles.labelSaldo}>Seu saldo</Text>
              <View style={styles.rowPontos}>
                <Text style={styles.valorPontosGrandes}>{pontosPerfil}</Text>
                <Text style={[styles.labelPontosTexto, { color: corMarca }]}> pontos</Text>
              </View>
              {valorPorPonto > 0 && (
                <Text style={styles.valorEquivalente}>
                  ≈ R$ {(Number(pontosPerfil) * valorPorPonto).toFixed(2)} em desconto
                </Text>
              )}
            </View>
            <View style={styles.cartaoBase}>
              <Text style={styles.cartaoNomeTitular} numberOfLines={1}>
                {(nome || 'CLIENTE').toUpperCase()}
              </Text>
              <Text style={[styles.cartaoSelo, { color: corMarca }]}>MEMBRO</Text>
            </View>
          </View>
        </View>

        {/* 2. CARD DE IDENTIDADE (DADOS DA CONTA) */}
        <View style={[styles.cardInfo, { marginTop: 20 }]}>
          <Text style={[styles.labelPerfil, { marginBottom: 15, textAlign: 'center', letterSpacing: 1 }]}>
            IDENTIDADE DIGITAL
          </Text>

          <View style={styles.secaoIdentidade}>
            <View style={styles.avatarMini}>
              <Text style={{ fontSize: 25 }}>👤</Text>
            </View>

            <View style={styles.dadosPrincipais}>
              {editando ? (
                <TextInput
                  style={styles.inputEdicaoIdentidade}
                  value={novoNome}
                  onChangeText={setNovoNome}
                  placeholder="Nome Completo"
                />
              ) : (
                <Text style={styles.nomeIdentidade}>{nome || "Cliente"}</Text>
              )}

              <Text style={styles.sublabelIdentidade}>WhatsApp</Text>
              {editando ? (
                <TextInput
                  style={styles.inputEdicaoIdentidade}
                  value={novoTelefone}
                  onChangeText={(txt) => setNovoTelefone(formatarTelefone(txt))}
                  keyboardType="phone-pad"
                />
              ) : (
                <Text style={styles.infoIdentidade}>{telefone || "Não cadastrado"}</Text>
              )}
            </View>
          </View>

          <View style={styles.divisor} />

          <Text style={styles.sublabelIdentidade}>CPF</Text>
          {editando ? (
            <TextInput
              style={styles.inputEdicaoIdentidade}
              value={novoCpf}
              onChangeText={(txt) => setNovoCpf(txt.replace(/\D/g, ''))}
              keyboardType="numeric"
              maxLength={11}
            />
          ) : (
            <Text style={styles.valorPerfil}>
              {cpf ? cpf.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4") : "Não informado"}
            </Text>
          )}

          {/* CONTAINER DE BOTÕES LADO A LADO */}
          <View style={{ flexDirection: 'row', marginTop: 25, gap: 10 }}>
            <TouchableOpacity
              style={[styles.btnAlterar, { flex: 1, marginTop: 0, height: 45, justifyContent: 'center' }]}
              onPress={editando ? salvarAlteracoes : () => {
                setNovoNome(nome); setNovoTelefone(telefone); setNovoCpf(cpf);
                setEditando(true);
              }}
            >
              <Text style={{ color: editando ? BRAND_GREEN : '#2980b9', fontWeight: 'bold', textAlign: 'center' }}>
                {editando ? "💾 Gravar" : "✏️ Editar"}
              </Text>
            </TouchableOpacity>

            {editando && (
              <TouchableOpacity
                style={[styles.btnAcaoIdentidade, styles.btnCancelarEdicao, { flex: 1, height: 45, justifyContent: 'center' }]}
                onPress={() => setEditando(false)}
              >
                <Text style={{ color: BRAND_GREEN, fontWeight: 'bold', textAlign: 'center' }}>
                  ✖ Cancelar
                </Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        {/* BOTÃO SAIR NO RODAPÉ DO CONTEÚDO */}
        <TouchableOpacity style={{ marginTop: 30 }} onPress={onSair}>
          <Text style={{ color: BRAND_GREEN, textAlign: 'center', fontWeight: '500' }}>Sair da Conta</Text>
        </TouchableOpacity>

        <TouchableOpacity style={{ marginTop: 22 }} onPress={onExcluirConta}>
          <Text style={{ color: '#c0392b', textAlign: 'center', fontSize: 13 }}>Excluir minha conta</Text>
        </TouchableOpacity>
        <TouchableOpacity style={{ marginTop: 14 }} onPress={() => Linking.openURL(URL_POLITICA_PRIVACIDADE)}>
          <Text style={{ color: '#888', textAlign: 'center', fontSize: 12, textDecorationLine: 'underline' }}>Política de Privacidade</Text>
        </TouchableOpacity>
      </View>
    </ScrollView>
    </KeyboardAvoidingView>
  );
};
function AppCliente() {
  // Estados de Fluxo e Navegação
  const [estaCadastrado, setEstaCadastrado] = useState(false);
  const [abaAtiva, setAbaAtiva] = useState('home'); // 'home', 'chat', 'pedidos'
  const [carregando, setCarregando] = useState(true);
  const [meusPedidos, setMeusPedidos] = useState<any[]>([]);
  const [carrinho, setCarrinho] = useState<any[]>([]);
  const insets = useSafeAreaInsets();
  const [busca, setBusca] = useState('');
  const [produtosFiltrados, setProdutosFiltrados] = useState<any[]>([]);
  const [categoriaAtiva, setCategoriaAtiva] = useState('Todos');
  const [metodoPagamento, setMetodoPagamento] = useState('entrega');
  const [tipoEntrega, setTipoEntrega] = useState('entrega'); // 'entrega' | 'retirada'
  const [carregandoLogin, setCarregandoLogin] = useState(false);
  // Dados
  const [nome, setNome] = useState('');
  const [telefone, setTelefone] = useState('');
  const [produtos, setProdutos] = useState<any[]>([]);
  const [mensagens, setMensagens] = useState<any[]>([]);
  const [input, setInput] = useState('');
  const [usuarioId, setUsuarioId] = useState<string | undefined>(undefined);
  const [endereco, setEndereco] = useState('');
  const [observacao, setObservacao] = useState('');
  // Pedido feito (carrinho esvazia) => limpa a observação pro próximo pedido
  useEffect(() => { if (carrinho.length === 0) setObservacao(''); }, [carrinho.length]);
  //const [mostrarCadastro, setMostrarCadastro] = useState(false); // Para controlar o modal de dados

  //const [editando, setEditando] = useState(false);
  // 'inicial' pede só o CPF e decide sozinho se é login ou cadastro (evita uma
  // tela extra perguntando "já é cliente?" antes de pedir qualquer dado).
  const [modoAcesso, setModoAcesso] = useState('inicial'); // 'inicial', 'cadastro'
  const [modalVisivel, setModalVisivel] = useState(false);
  const [statusPagamento, setStatusPagamento] = useState<'sucesso' | 'erro'>('sucesso');
  const flatListRef = useRef<FlatList>(null);
  const [modalPixVisivel, setModalPixVisivel] = useState(false);
  const [pixCopiaECola, setPixCopiaECola] = useState('');
  const [modalCartaoVisivel, setModalCartaoVisivel] = useState(false);
  const [tecladoVisivel, setTecladoVisivel] = useState(false);
  const [novoCpf, setNovoCpf] = useState(""); // Valor que está sendo digitado
  const [cpf, setCpf] = useState('');
  const [pontosPerfil, setPontosPerfil] = useState(0);

  // --- Configuração vinda do GestorChef (marca, banner, fidelidade) ---
  const [appCfg, setAppCfg] = useState<any>({});
  const [cupom, setCupom] = useState('');
  const [cupomAplicado, setCupomAplicado] = useState<any>(null);
  const [usarPontos, setUsarPontos] = useState(false);
  const corMarca = appCfg.corPrimaria || BRAND_GREEN;
  const nomeAppExibicao = appCfg.nomeApp || BRAND_NAME;
  const usaLogotipo = appCfg.identidadeTipo === 'logo' && !!appCfg.logoUrl;
  const estiloFonteMarca = FONT_STYLE_MAP[appCfg.fontFamily as string] || FONT_STYLE_MAP.italico;
  const tamanhoFonteMarca = FONT_SIZE_MAP[appCfg.fontSize as string] || FONT_SIZE_MAP.grande;

  useEffect(() => {
    const unsub = onSnapshot(doc(dbModular, 'app_config', 'geral'), (s: any) => {
      setAppCfg(s && s.exists() ? (s.data() || {}) : {});
    }, () => { });
    return () => unsub();
  }, []);

  // Cardápio em tempo real — antes era uma leitura única no login, então um
  // item esgotado (disponivel/disponivel_online) enquanto o app já estava
  // aberto continuava aparecendo pro cliente até ele fechar e reabrir o app.
  useEffect(() => {
    const q = query(collection(dbModular, 'cardapio'), where('disponivel', '==', true));
    const unsub = onSnapshot(q, (snapshot: any) => {
      const listaProd = snapshot.docs
        .map((d: any) => ({ id: d.id, ...d.data() }))
        .filter((p: any) => p.disponivel_online !== false);
      setProdutos(listaProd);
    }, () => { });
    return () => unsub();
  }, []);

  // --- Horário de funcionamento + bairros/taxa de entrega (mesma config do bot do WhatsApp) ---
  const [horarioCfg, setHorarioCfg] = useState<any>(null);
  const [datasEspeciais, setDatasEspeciais] = useState<any>(null);
  const [feriasCfg, setFeriasCfg] = useState<any>(null);
  const [lojaFechada, setLojaFechada] = useState(false);
  const [horarioTexto, setHorarioTexto] = useState('');
  const [bairro, setBairro] = useState('');
  const [bairrosEntrega, setBairrosEntrega] = useState<string[]>([]);
  const [taxaEntrega, setTaxaEntrega] = useState(0);
  // Previsão de tempo mostrada na aba Pedidos (ver SecaoPedidos) — sem isso o
  // cliente não tem nenhuma noção de prazo no app e acaba mandando mensagem
  // no WhatsApp perguntando quanto falta, gerando atendimento desnecessário.
  const [tempoEstimadoEntrega, setTempoEstimadoEntrega] = useState(40);
  const [tempoEstimadoRetirada, setTempoEstimadoRetirada] = useState(40);
  useEffect(() => {
    const unsub = onSnapshot(doc(dbModular, 'configuracoes', 'bot'), (s: any) => {
      const d = s && s.exists() ? (s.data() || {}) : {};
      setHorarioCfg(d.horario_funcionamento || null);
      setDatasEspeciais(Array.isArray(d.datas_especiais) ? d.datas_especiais : null);
      setFeriasCfg({ ativo: d.ferias_ativo === true, inicio: d.ferias_inicio, fim: d.ferias_fim, mensagem: d.ferias_mensagem });
      setBairrosEntrega(Array.isArray(d.bairros_entrega) ? d.bairros_entrega : []);
      setTaxaEntrega(Number(d.taxa_entrega) || 0);
      setTempoEstimadoEntrega(Number(d.tempo_estimado_entrega) || 40);
      setTempoEstimadoRetirada(Number(d.tempo_estimado_retirada) || 40);
    }, () => { });
    return () => unsub();
  }, []);
  useEffect(() => {
    function recalcular() {
      const { aberto, texto } = calcularHorarioFuncionamento(horarioCfg, datasEspeciais, feriasCfg);
      setLojaFechada(!aberto);
      setHorarioTexto(texto);
    }
    recalcular();
    const intervalo = setInterval(recalcular, 60000);
    return () => clearInterval(intervalo);
  }, [horarioCfg, datasEspeciais, feriasCfg]);

  const [destaquesGrupos, setDestaquesGrupos] = useState<any[]>([]);
  const [heroUrl, setHeroUrl] = useState('');
  useEffect(() => {
    const unsub = onSnapshot(doc(dbModular, 'app_config', 'destaques'), (s: any) => {
      const d = s && s.exists() ? (s.data() || {}) : {};
      setDestaquesGrupos(Array.isArray(d.grupos) ? d.grupos : []);
      setHeroUrl(d.heroUrl || '');
    }, () => { });
    return () => unsub();
  }, []);

  // Promoções (Marketing & App → Promoções): quando existe pelo menos uma
  // ativa, elas tomam o lugar das vitrines de destaque na home (carrossel).
  const [promocoesAtivas, setPromocoesAtivas] = useState<any[]>([]);
  useEffect(() => {
    const unsub = onSnapshot(collection(dbModular, 'promocoes'), (snap: any) => {
      const lista = snap.docs
        .map((d: any) => ({ id: d.id, ...d.data() }))
        .filter((p: any) => p.ativo !== false)
        .sort((a: any, b: any) => (Number(a.ordem) || 0) - (Number(b.ordem) || 0));
      setPromocoesAtivas(lista);
    }, () => { });
    return () => unsub();
  }, []);

  const corFundoVitrine = appCfg.corSecundaria || '#ffffff';

  const destaquesResolvidos = React.useMemo(() => {
    return destaquesGrupos
      .map((g: any) => ({
        ...g,
        produtos: (g.produtosIds || [])
          .map((id: string) => produtos.find(p => p.id === id))
          .filter(Boolean)
      }))
      .filter((g: any) => g.produtos.length > 0);
  }, [destaquesGrupos, produtos]);

  const [dadosCartao, setDadosCartao] = useState({
    numero: '',
    nomeTitular: '',
    cpf: '',
    validade: '',
    cvv: ''
  });
  // Opt-in explícito pra guardar os dados do cartão no aparelho (SecureStore)
  // e pré-preencher da próxima vez — antes salvava sempre, sem perguntar.
  const [salvarCartao, setSalvarCartao] = useState(true);

  const calcularSubtotal = () =>
    carrinho.reduce((acc, item) => acc + (Number(item.preco) || 0), 0);

  const calcularDesconto = () => {
    if (!cupomAplicado) return 0;
    const sub = calcularSubtotal();
    if (sub < (Number(cupomAplicado.minimo) || 0)) return 0;
    const d = cupomAplicado.tipo === 'percentual'
      ? sub * (Number(cupomAplicado.valor) / 100)
      : Number(cupomAplicado.valor) || 0;
    return Math.min(d, sub);
  };

  // --- Resgate de pontos (regras do GestorChef) ---
  // Dois modos de liberar o resgate: por quantidade mínima de pontos
  // (minResgate, o original) ou por valor mínimo de desconto (qualquer
  // saldo que já valha pelo menos valorMinimoResgate em R$).
  const valorPorPonto = Number(appCfg.valorPorPonto) || 0;
  const minResgate = Number(appCfg.minResgate) || 0;
  const modoResgate = appCfg.modoResgate === 'valor' ? 'valor' : 'pontos';
  const valorMinimoResgate = Number(appCfg.valorMinimoResgate) || 1;
  const valorDisponivelPontos = pontosPerfil * valorPorPonto;
  const fidelidadeHabilitada = appCfg.fidelidadeAtiva !== false && valorPorPonto > 0 && pontosPerfil > 0;
  const podeResgatar = fidelidadeHabilitada && (
    modoResgate === 'valor' ? valorDisponivelPontos >= valorMinimoResgate : pontosPerfil >= minResgate
  );
  // Aviso de "quase lá" quando o cliente já tem pontos mas ainda não bateu o
  // mínimo — sem isso, o bloco de resgate simplesmente não aparece e passa a
  // impressão de que o recurso nem existe.
  const dicaResgatePontos = !podeResgatar && fidelidadeHabilitada
    ? (modoResgate === 'valor'
      ? `Você já tem R$ ${valorDisponivelPontos.toFixed(2)} em pontos — resgate liberado a partir de R$ ${valorMinimoResgate.toFixed(2)}.`
      : `Faltam ${Math.max(0, minResgate - pontosPerfil)} pontos pra poder resgatar (mínimo de ${minResgate}).`)
    : '';

  const calcularDescontoResgate = () => {
    if (!usarPontos || !podeResgatar) return 0;
    const restante = Math.max(0, calcularSubtotal() - calcularDesconto());
    return Math.min(pontosPerfil * valorPorPonto, restante);
  };
  const pontosUsados = () =>
    valorPorPonto > 0 ? Math.round(calcularDescontoResgate() / valorPorPonto) : 0;

  // Taxa de entrega soma no total pago de verdade (inclusive PIX/cartão) —
  // igual ao bot, que sempre inclui taxa_entrega no valor_total do pedido.
  const calcularTotal = () =>
    Math.max(0, calcularSubtotal() - calcularDesconto() - calcularDescontoResgate()
      + (tipoEntrega === 'entrega' ? taxaEntrega : 0)).toFixed(2);

  const aplicarCupom = async () => {
    const code = (cupom || '').trim().toUpperCase();
    if (!code) return;
    try {
      const snap = await getDocs(query(
        collection(dbModular, 'cupons'),
        where('codigo', '==', code),
        where('ativo', '==', true)
      ));
      if (snap.empty) { showAlert('Cupom', 'Cupom inválido ou inativo.'); setCupomAplicado(null); return; }
      const c: any = snap.docs[0].data();
      if (c.validade && c.validade.toDate && c.validade.toDate() < new Date()) {
        showAlert('Cupom', 'Este cupom está expirado.'); setCupomAplicado(null); return;
      }
      setCupomAplicado(c);
      showAlert('Cupom', 'Cupom aplicado com sucesso! 🎉');
    } catch (e: any) {
      showAlert('Cupom', 'Não foi possível validar: ' + (e?.message || e));
    }
  };

  // Pontos de fidelidade: soma o pontos_fidelidade cadastrado de cada item do carrinho;
  // só usa a regra global (valor × pontos por R$) para itens sem pontos próprios definidos.
  const pontosDoPedido = (itensCarrinho: any[]) => {
    if (appCfg.fidelidadeAtiva === false) return 0;
    const ppr = Number(appCfg.pontosPorReal) || 0;
    return itensCarrinho.reduce((total, item) => {
      const temPontosProprios = item.pontos_fidelidade !== undefined && item.pontos_fidelidade !== null;
      const ptsItem = temPontosProprios
        ? Number(item.pontos_fidelidade) || 0
        : Math.floor((Number(item.preco) || 0) * ppr);
      return total + ptsItem;
    }, 0);
  };
  useEffect(() => {
    const showSubscription = Keyboard.addListener('keyboardDidShow', () => setTecladoVisivel(true));
    const hideSubscription = Keyboard.addListener('keyboardDidHide', () => setTecladoVisivel(false));

    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, []);
  useEffect(() => {
    const tratarLink = async () => {
      // Captura a URL se o app estava fechado e abriu pelo link
      const urlInicial = await Linking.getInitialURL();
      if (urlInicial) console.log("App abriu com esta URL:", urlInicial);
    };

    const assinatura = Linking.addEventListener('url', (event) => {
      console.log("URL recebida com app aberto:", event.url);

      // Teste forçar a navegação manual se a tela ficar preta
      if (event.url.includes('approved')) {
        // Se estiver usando o router do Expo:
        // router.push('/pedidos'); 
        setModalVisivel(true);
        setStatusPagamento('sucesso');
      }
    });

    tratarLink();
    return () => assinatura.remove();
  }, []);
  useEffect(() => {
    // Sem depender da aba: o saldo de pontos é usado também na Sacola (resgate)
    // e no cartão de fidelidade — travar a busca até o cliente abrir a aba
    // Perfil deixava o valor em 0 em qualquer outro lugar até essa visita.
    if (!usuarioId) return;

    // Escuta o documento do usuário em tempo real
    const userRef = doc(dbModular, "usuarios_app", usuarioId);

    const unsubscribe = onSnapshot(userRef, (docSnap) => {
      if (docSnap.exists()) {
        setPontosPerfil(docSnap.data().pontos || 0);
      }
    });

    return () => unsubscribe();
  }, [usuarioId]);

  // Bypass de pagamento só pro CPF reservado de revisão de loja (ver
  // CPF_REVISOR_LOJAS) — pula o Mercado Pago inteiro e aprova na hora.
  // forma_pagamento contém "Dinheiro" de propósito: é o sinal que o painel
  // já usa pra NUNCA enfileirar emissão automática de NFC-e (ver app.js,
  // "ehDinheiro"), então esse pedido de teste nunca gera nota fiscal real.
  const finalizarPedidoTesteRevisor = async () => {
    const acumulador: Record<string, any> = {};
    carrinho.forEach((item: any) => {
      const nomeItem = item.nome_exibicao || item.nome;
      if (!acumulador[nomeItem]) acumulador[nomeItem] = { nome: nomeItem, qtd: 0, preco: item.preco };
      acumulador[nomeItem].qtd += 1;
    });
    const itensFormatados = Object.values(acumulador).map((item: any) => ({
      nome: item.qtd > 1 ? `${item.qtd}x ${item.nome}` : item.nome,
      preco: item.preco,
      quantidade: item.qtd
    }));
    await addDoc(collection(db, "pedidos"), {
      origem: "APP",
      usuario_id: usuarioId,
      nome_cliente: nome || 'Revisor loja de apps',
      telefone_cliente: telefone,
      tipo_entrega: tipoEntrega === 'retirada' ? 'RETIRADA' : 'ENTREGA',
      endereco: tipoEntrega === 'retirada' ? 'Retirada no balcão' : endereco,
      bairro: tipoEntrega === 'retirada' ? null : (bairro || null),
      taxa_entrega: tipoEntrega === 'entrega' ? taxaEntrega : 0,
      itens: itensFormatados,
      valor_total: calcularTotal(),
      forma_pagamento: 'Revisão de loja (Dinheiro)',
      status: 'PENDENTE_PREPARO',
      hora_pedido: serverTimestamp(),
      data_formatada: new Date().toLocaleString('pt-BR')
    });
    setStatusPagamento('sucesso');
    setModalVisivel(true);
    setCarrinho([]);
    setUsarPontos(false);
    setAbaAtiva('pedidos');
  };

  const processarPagamentoPix = async () => {
    // 0. Endereço/bairro obrigatórios apenas em entrega
    if (tipoEntrega === 'entrega' && (!endereco || endereco.trim() === '')) {
      showAlert("Atenção", "Preencha o endereço de entrega antes de pagar.");
      setAbaAtiva('sacola');
      return;
    }
    if (tipoEntrega === 'entrega' && bairrosEntrega.length > 0 && !bairro) {
      showAlert("Atenção", "Selecione o bairro da entrega.");
      setAbaAtiva('sacola');
      return;
    }

    // 1. Validação de CPF
    const cpfLimpo = cpf.replace(/\D/g, '');
    if (cpfLimpo.length !== 11) {
      showAlert("Erro", "Por favor, preencha seu CPF corretamente na aba Perfil.");
      return;
    }

    if (carrinho.length === 0) return;

    if (cpfLimpo === CPF_REVISOR_LOJAS) {
      setCarregandoLogin(true);
      try { await finalizarPedidoTesteRevisor(); } finally { setCarregandoLogin(false); }
      return;
    }

    const disponivelOk = await checarDisponibilidadeCarrinho(carrinho, setCarrinho);
    if (!disponivelOk) return;

    setCarregandoLogin(true);

    // 2. GERAÇÃO DA CHAVE DE IDEMPOTÊNCIA (Evita o erro de Header Null)
    const idempotencyKey = Math.random().toString(36).substring(2, 15);

    try {
      // Gere a chave aqui fora
      const idempotencyKey = "key-" + Date.now() + "-" + Math.random().toString(36).substring(7);

      const response = await fetch(`https://us-central1-${firebaseConfig.projectId}.cloudfunctions.net/processarPagamentoDireto`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify({
          payment_method_id: "pix",
          idempotency_key: idempotencyKey,
          item: {
            title: `Pedido ${nomeAppExibicao}`,
            total: parseFloat(calcularTotal())
          },
          email: clientConfig.emailPagamentoPadrao,
          nome: nome,
          cpf: cpfLimpo
        })
      });

      const resultado = await response.json();

      if (resultado.status === 'pending') {
        const codigoPix: string = resultado.point_of_interaction.transaction_data.qr_code;
        setPixCopiaECola(codigoPix);

        // --- AGRUPAMENTO DE ITENS (Igual ao Cartão para a Cozinha ler certo) ---
        const acumulador: Record<string, any> = {};
        carrinho.forEach((item: any) => {
          const nomeItem = item.nome_exibicao || item.nome;
          if (!acumulador[nomeItem]) {
            acumulador[nomeItem] = { nome: nomeItem, qtd: 0, preco: item.preco };
          }
          acumulador[nomeItem].qtd += 1;
        });

        const itensFormatados = Object.values(acumulador).map((item: any) => ({
          nome: item.qtd > 1 ? `${item.qtd}x ${item.nome}` : item.nome,
          preco: item.preco,
          quantidade: item.qtd
        }));

        // Pontos resgatados: só ficam registrados no pedido aqui — o débito de
        // verdade só acontece quando o webhook confirmar o pagamento (igual ao
        // crédito dos pontos ganhos). Debitar agora, com o PIX ainda pendente,
        // fazia o cliente perder os pontos pra sempre se o PIX expirasse ou o
        // pedido fosse cancelado, já que nada devolvia esse saldo.
        const pontosResgatadosNoPedido = usarPontos ? pontosUsados() : 0;

        // 3. Salvar no Firestore
        await addDoc(collection(db, "pedidos"), {
          origem: "APP",
          usuario_id: usuarioId,
          nome_cliente: nome,
          telefone_cliente: telefone,
          tipo_entrega: tipoEntrega === 'retirada' ? 'RETIRADA' : 'ENTREGA',
          endereco: tipoEntrega === 'retirada' ? 'Retirada no balcão' : endereco,
          ...(observacao.trim() ? { observacao: observacao.trim() } : {}),
          bairro: tipoEntrega === 'retirada' ? null : (bairro || null),
          taxa_entrega: tipoEntrega === 'entrega' ? taxaEntrega : 0,
          itens: itensFormatados, // 🔥 Lista agrupada e formatada
          valor_total: calcularTotal(),
          forma_pagamento: 'PIX', // 🔥 CORREÇÃO: Mudado de CARTAO para PIX
          // CPF do cliente (já usado no pagamento acima) — necessário pra emitir
          // NFC-e: operação não presencial (indPres=4) exige destinatário
          // identificado, senão a SEFAZ rejeita a nota (schema/regra fiscal).
          cpf_cliente: cpfLimpo,
          pagamento_id: resultado.id,
          pix_copia_cola: codigoPix, // permite reabrir o código na aba Pedidos se o cliente sair da tela
          status: 'AGUARDANDO_PIX', // 🔥 CORREÇÃO: Começa como aguardando o pagamento
          pontos_a_creditar: pontosDoPedido(carrinho), // creditado pelo webhook quando o MP confirmar o pagamento
          pontos_resgatados: pontosResgatadosNoPedido, // debitado pelo webhook junto com o crédito, só quando o PIX for confirmado
          // Desconto concedido (cupom e pontos separados) — o painel do gestor
          // soma isso; antes só o valor_total final era gravado.
          desconto_cupom: Number(calcularDesconto().toFixed(2)),
          desconto_pontos: Number(calcularDescontoResgate().toFixed(2)),
          valor_desconto: Number((calcularDesconto() + calcularDescontoResgate()).toFixed(2)),
          cupom_codigo: cupomAplicado?.codigo || null,
          hora_pedido: serverTimestamp(),
          data_formatada: new Date().toLocaleString('pt-BR')
        });

        setModalPixVisivel(true);
        setCarrinho([]);
        setUsarPontos(false);

      } else {
        showAlert("Erro no PIX", resultado.message || "Não foi possível gerar o código.");
      }
    } catch (error) {
      console.error("Erro ao processar PIX:", error);
      showAlert("Erro de Conexão", "Não conseguimos falar com o servidor.");
    } finally {
      setCarregandoLogin(false);
    }
  };
  const processarPagamentoAPI = async (dadosCartaoEnviados: any) => {
    // CPF: usa o do cartão se preenchido, senão puxa o do perfil (igual ao PIX)
    const cpfFinal = (dadosCartaoEnviados?.cpf || cpf || '').replace(/\D/g, '');

    if (cpfFinal === CPF_REVISOR_LOJAS) {
      setCarregandoLogin(true);
      try { await finalizarPedidoTesteRevisor(); } finally { setCarregandoLogin(false); }
      return;
    }

    // 1. Verificação inicial "blindada" contra campos vazios ou nulos
    if (!dadosCartaoEnviados?.numero || !dadosCartaoEnviados?.cvv || !dadosCartaoEnviados?.validade) {
      showAlert("Erro", "Preencha todos os dados do cartão.");
      return;
    }
    if (cpfFinal.length !== 11) {
      showAlert("Erro", "Preencha seu CPF corretamente na aba Perfil.");
      return;
    }
    if (tipoEntrega === 'entrega' && (!endereco || endereco.trim() === '')) {
      showAlert("Atenção", "Preencha o endereço de entrega antes de pagar.");
      setAbaAtiva('sacola');
      return;
    }
    if (tipoEntrega === 'entrega' && bairrosEntrega.length > 0 && !bairro) {
      showAlert("Atenção", "Selecione o bairro da entrega.");
      setAbaAtiva('sacola');
      return;
    }
    const disponivelOk = await checarDisponibilidadeCarrinho(carrinho, setCarrinho);
    if (!disponivelOk) return;

    setCarregandoLogin(true);
    try {
      // 2. Validade tolerante: aceita "MM/AA" ou "MMAA" (ex.: 11/30 ou 1130)
      const validadeNum = String(dadosCartaoEnviados.validade).replace(/\D/g, '');
      if (validadeNum.length !== 4) {
        throw new Error("Validade inválida. Use MM/AA (ex.: 11/30).");
      }

      const mesLimpo = parseInt(validadeNum.slice(0, 2), 10);
      const anoCompleto = parseInt(`20${validadeNum.slice(2, 4)}`, 10);

      if (!(mesLimpo >= 1 && mesLimpo <= 12)) {
        throw new Error("Mês da validade inválido.");
      }

      // --- PASSO A0: Identificar a bandeira pelo número do cartão ---
      // O Mercado Pago exige payment_method_id (visa/master/...) pra cobrar
      // via API direta — sem isso o pagamento é recusado com um erro sem
      // status_detail, que aparecia como "Motivo: undefined" pro cliente.
      const numeroLimpo = dadosCartaoEnviados.numero.replace(/\s/g, '');
      const paymentMethodId = detectarPaymentMethodId(numeroLimpo);
      if (!paymentMethodId) {
        throw new Error("Não foi possível identificar a bandeira do cartão pelo número informado.");
      }

      // --- PASSO A: Gerar Token do Cartão ---
      const responseToken = await fetch(`https://api.mercadopago.com/v1/card_tokens?public_key=${clientConfig.mercadoPagoPublicKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          card_number: dadosCartaoEnviados.numero.replace(/\s/g, ''),
          expiration_month: mesLimpo,
          expiration_year: anoCompleto,
          security_code: dadosCartaoEnviados.cvv,
          cardholder: {
            name: dadosCartaoEnviados.nomeTitular || "Titular",
            identification: {
              type: "CPF",
              number: cpfFinal
            }
          }
        })
      });

      const tokenData = await responseToken.json();

      if (!tokenData.id) {
        console.error("Erro MP Token:", JSON.stringify(tokenData));
        const msgToken = tokenData?.message || tokenData?.cause?.[0]?.description || 'dados do cartão recusados.';
        throw new Error(`Cartão recusado pelo Mercado Pago: ${msgToken}`);
      }

      // --- PASSO B: Processar Pagamento na Cloud Function ---
      const responsePagamento = await fetch(`https://us-central1-${firebaseConfig.projectId}.cloudfunctions.net/processarPagamentoDireto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: tokenData.id,
          payment_method_id: paymentMethodId,
          item: {
            title: `Pedido ${nomeAppExibicao}`,
            total: parseFloat(calcularTotal()),
          },
          email: clientConfig.emailPagamentoPadrao
        })
      });

      const resultado = await responsePagamento.json();

      // --- LÓGICA DE AGRUPAMENTO DE ITENS ---
      interface ItemAgrupado {
        nome: string;
        qtd: number;
        preco: number;
      }

      const acumulador: Record<string, ItemAgrupado> = {};

      carrinho.forEach((item: any) => {
        const nome = item.nome_exibicao || item.nome;
        if (!acumulador[nome]) {
          acumulador[nome] = { nome: nome, qtd: 0, preco: Number(item.preco) };
        }
        acumulador[nome].qtd += 1;
      });

      const itensFormatados = Object.values(acumulador).map((item) => ({
        nome: item.qtd > 1 ? `${item.qtd}x ${item.nome}` : item.nome,
        preco: item.preco,
        quantidade: item.qtd
      }));

      // --- PASSO C: Se aprovado, ATUALIZAR PONTOS E SALVAR PEDIDO ---
      if (resultado.status === 'approved' || resultado.status === 'in_process') {

        // Validação de Segurança do TypeScript
        if (!usuarioId) {
          console.error("ERRO CRÍTICO: Usuário ID indefinido ao processar pagamento.");
          showAlert("Erro", "Não foi possível identificar o usuário para creditar pontos.");
          return;
        }

        // 1. Calcula os pontos somando o pontos_fidelidade cadastrado de cada item do carrinho
        const totalPontosGanhos = pontosDoPedido(carrinho);
        const pontosResgatadosNoPedido = usarPontos ? pontosUsados() : 0;
        console.log("Total de pontos calculados (regra):", totalPontosGanhos);

        // 2. ATUALIZAÇÃO DOS PONTOS
        try {
          // 'usuarioId' agora é garantido como string devido ao if(!usuarioId) acima
          const clienteRef = doc(dbModular, "usuarios_app", usuarioId);

          await updateDoc(clienteRef, {
            pontos: increment(totalPontosGanhos - pontosResgatadosNoPedido)
          });
          showAlert(
            "🎉 Parabéns!",
            `Pagamento aprovado!\n\nVocê acaba de ganhar +${totalPontosGanhos} pontos fidelidade. Continue assim para trocar por descontos nas compras!`,
            [{ text: "Sensacional!", onPress: () => console.log("Feedback fechado") }]
          );
          console.log("✅ Pontos creditados com sucesso no ID:", usuarioId);
        } catch (err: any) {
          console.error("⚠️ Erro ao atualizar pontos, tentando criar...", err);

          // Se der erro (ex: documento não existe), cria um novo
          if (err.code === 'not-found' || String(err).includes('not found')) {
            const clienteRef = doc(dbModular, "usuarios_app", usuarioId);
            await setDoc(clienteRef, { pontos: totalPontosGanhos - pontosResgatadosNoPedido }, { merge: true });
            console.log("✅ Documento criado e pontos creditados!");
          }
        }
        // 3. Salva os dados locais (Segurança e Cache)
        await storageSet('endereco_salvo', endereco);
        // Cartão só é salvo se o cliente marcou a opção no modal — antes
        // salvava sempre, sem pedir permissão.
        if (salvarCartao) {
          const dadosParaSalvar = {
            numero: dadosCartaoEnviados.numero,
            nomeTitular: dadosCartaoEnviados.nomeTitular,
            cpf: dadosCartaoEnviados.cpf,
            validade: dadosCartaoEnviados.validade
          };
          await storageSet('dados_cartao', JSON.stringify(dadosParaSalvar));
        } else {
          await storageDelete('dados_cartao');
        }

        // 4. Registra o pedido no Firestore
        try {
          await addDoc(collection(db, "pedidos"), {
            origem: "APP",
            usuario_id: usuarioId,
            nome_cliente: nome,
            telefone_cliente: telefone,
            tipo_entrega: tipoEntrega === 'retirada' ? 'RETIRADA' : 'ENTREGA',
            endereco: tipoEntrega === 'retirada' ? 'Retirada no balcão' : endereco,
            ...(observacao.trim() ? { observacao: observacao.trim() } : {}),
            bairro: tipoEntrega === 'retirada' ? null : (bairro || null),
            taxa_entrega: tipoEntrega === 'entrega' ? taxaEntrega : 0,
            itens: itensFormatados,
            valor_total: calcularTotal(),
            pontos_gerados: totalPontosGanhos,
            pontos_resgatados: pontosResgatadosNoPedido,
            // Desconto concedido (cupom e pontos separados) — o painel do gestor
            // soma isso; antes só o valor_total final era gravado.
            desconto_cupom: Number(calcularDesconto().toFixed(2)),
            desconto_pontos: Number(calcularDescontoResgate().toFixed(2)),
            valor_desconto: Number((calcularDesconto() + calcularDescontoResgate()).toFixed(2)),
            cupom_codigo: cupomAplicado?.codigo || null,
            forma_pagamento: 'CARTAO',
            // CPF do cliente (já usado no pagamento acima) — necessário pra emitir
            // NFC-e: operação não presencial (indPres=4) exige destinatário
            // identificado, senão a SEFAZ rejeita a nota (schema/regra fiscal).
            cpf_cliente: cpfFinal,
            pagamento_id: resultado.id,
            status: 'PENDENTE_PREPARO',
            hora_pedido: serverTimestamp(),
            data_formatada: new Date().toLocaleString('pt-BR')
          });

          await storageSet('dados_usuario', JSON.stringify({ nome, telefone, endereco }));

          // Sucesso Final
          setStatusPagamento('sucesso');
          setModalVisivel(true);
          setCarrinho([]);
          setUsarPontos(false);
          setAbaAtiva('pedidos');

        } catch (dbError) {
          console.error("Erro ao salvar pedido:", dbError);
          showAlert("Aviso", "Pagamento aprovado, mas o registro falhou. Fale com a loja.");
        }

      } else {
        showAlert("Pagamento Recusado", `Motivo: ${resultado.status_detail || resultado.status || resultado.message || 'não foi possível processar o cartão.'}`);
      }

    } catch (error: any) {
      console.error("Erro geral na função:", error);
      showAlert("Erro no Pagamento", error.message);
    } finally {
      setCarregandoLogin(false);
    }
  };

  const aplicarMascaraTelefone = (valor: string) => {
    let v = valor.replace(/\D/g, ""); // Remove tudo que não é número
    if (v.length > 11) v = v.substring(0, 11);

    if (v.length > 10) {
      return `(${v.substring(0, 2)}) ${v.substring(2, 7)}-${v.substring(7, 11)}`;
    } else if (v.length > 6) {
      return `(${v.substring(0, 2)}) ${v.substring(2, 6)}-${v.substring(6, 10)}`;
    } else if (v.length > 2) {
      return `(${v.substring(0, 2)}) ${v.substring(2)}`;
    }
    return v;
  };
  const salvarCacheLocal = async (dados: any) => {
    try {
      await storageSet('dados_usuario', JSON.stringify(dados));
    } catch (e) { console.error("Erro ao salvar cache", e); }
  };


  //  USEEFFECT GLOBAL ---
  useEffect(() => {
    if (!usuarioId || typeof usuarioId !== 'string' || !estaCadastrado) {
      console.log("Aguardando credenciais válidas...");
      return;
    }

    console.log("Iniciando escuta modular de pedidos para:", usuarioId);

    // Criando a query da forma correta para o SDK moderno
    const q = query(
      collection(db, "pedidos"),
      where("usuario_id", "==", usuarioId),
      orderBy("hora_pedido", "desc")
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      // Pedido cancelado some da lista do cliente automaticamente — ficar
      // empilhando cancelado por cancelado só confundia e poluía a aba.
      const lista = snapshot.docs
        .map(doc => ({ id: doc.id, ...doc.data() }))
        .filter((p: any) => p.status !== 'CANCELADO');
      setMeusPedidos(lista);
    }, (error) => {
      // 🔥 SE O ERRO APARECER AQUI: Procure um link no terminal/console
      console.error("Erro na escuta de pedidos:", error);
    });

    return () => unsubscribe();
  }, [usuarioId, estaCadastrado]);
  // Função para adicionar itens (useCallback: identidade estável entre re-renders,
  // necessário pra CartaoProduto memoizado não perder o memo por causa de uma prop nova)
  const adicionarAoCarrinho = useCallback((produto: any) => {
    const novoItem = {
      ...produto,
      // Garante um ID único para cada clique, mesmo que seja o mesmo produto
      id_carrinho: Math.random().toString(36).slice(2, 9) + Date.now()
    };
    setCarrinho(prevCarrinho => [...prevCarrinho, novoItem]);
  }, []);

  const aplicarFiltros = (lista: any[], termoBusca: string, categoria: string) => {
    let resultado = lista;

    if (categoria && categoria !== 'Todos') {
      resultado = resultado.filter(p =>
        String(p.categoria || 'Outros').trim().toLowerCase() === categoria.toLowerCase()
      );
    }

    const termo = termoBusca.toLowerCase().trim();
    if (termo !== '') {
      resultado = resultado.filter(p => {
        const nomeProd = String(p.nome_exibicao || p.nome || "").toLowerCase();
        const ingrProd = String(p.ingredientes || "").toLowerCase();
        return nomeProd.includes(termo) || ingrProd.includes(termo);
      });
    }

    return resultado;
  };

  const executarBusca = () => {
    setProdutosFiltrados(aplicarFiltros(produtos, busca, categoriaAtiva));
  };

  useEffect(() => {
    async function inicializar() {
      try {
        // 1. Tenta carregar ID e Dados do Cache Local
        const idSalvo = await storageGet('user_id');
        const cacheDados = await storageGet('dados_usuario');
        const cartaoSalvo = await storageGet('dados_cartao');

        if (idSalvo) {
          setUsuarioId(idSalvo);

          if (cacheDados) {
            const user = JSON.parse(cacheDados);
            setNome(user.nome || '');
            setTelefone(user.telefone || '');
            setEndereco(user.endereco || '');

            // Carregar CPF do Cache
            if (user.cpf) setCpf(user.cpf);

            setEstaCadastrado(true);
            console.log("🚀 Login rápido via cache local");
          }

          if (cartaoSalvo) {
            const c = JSON.parse(cartaoSalvo);
            setDadosCartao({
              numero: c.numero || '',
              nomeTitular: c.nomeTitular || '',
              cpf: c.cpf || '',
              validade: c.validade || '',
              cvv: ''
            });
          }

          // Se tem ID mas não tem cache, busca no banco
          const userDoc = await db.collection('usuarios_app').doc(idSalvo).get();
          if (userDoc.exists) {
            const d = userDoc.data();
            setNome(d?.nome || '');
            setTelefone(d?.telefone || '');

            // 🔥 CORREÇÃO 2: Carregar CPF do Firebase
            if (d?.cpf) setCpf(d.cpf);

            setEstaCadastrado(true);

            // Importante: salvarCacheLocal deve incluir o CPF agora
            salvarCacheLocal({
              nome: d?.nome,
              telefone: d?.telefone,
              endereco: d?.endereco,
              cpf: d?.cpf // Garante que o CPF vá para o cache também
            });
          }
        }

      } catch (error) {
        console.error("Erro ao carregar dados:", error);
      } finally {
        setCarregando(false);
      }
    }
    inicializar();
  }, []);
  useEffect(() => {
    setProdutosFiltrados(aplicarFiltros(produtos, busca, categoriaAtiva));
  }, [busca, produtos, categoriaAtiva]);

  const categoriasDisponiveis = React.useMemo(() => {
    const unicas = new Set<string>();
    produtos.forEach(p => {
      const cat = String(p.categoria || 'Outros').trim();
      if (cat) unicas.add(cat.charAt(0).toUpperCase() + cat.slice(1).toLowerCase());
    });
    return ['Todos', ...Array.from(unicas)];
  }, [produtos]);
  const verificarOuCadastrar = async () => {
    // 1. Limpeza e Validação Básica de CPF
    const cpfLimpo = cpf.replace(/\D/g, '');
    if (cpfLimpo.length !== 11) {
      return showAlert("CPF Inválido", "Por favor, insira o CPF completo com 11 dígitos.");
    }

    setCarregandoLogin(true);

    try {
      // 2. Consulta ao Firestore pelo CPF
      const snapshot = await db.collection('usuarios_app')
        .where('cpf', '==', cpfLimpo)
        .limit(1)
        .get();

      if (!snapshot.empty) {
        // --- CASO: USUÁRIO ENCONTRADO (LOGIN) ---
        const userDoc = snapshot.docs[0];
        const dados = userDoc.data();

        // Salva no cache local para evitar futuras consultas
        await storageSet('user_id', userDoc.id);
        await salvarCacheLocal(dados);

        setNome(dados.nome || '');
        setTelefone(dados.telefone || '');
        setEndereco(dados.endereco || '');
        setUsuarioId(userDoc.id);
        setEstaCadastrado(true);
        setAbaAtiva('home');

        showAlert("Sucesso", `Bem-vindo de volta, ${dados.nome}!`);
      } else {
        // --- CASO: USUÁRIO NÃO ENCONTRADO ---

        // CPF não encontrado na primeira tentativa: revela os campos de nome/
        // WhatsApp na hora, sem alerta de confirmação — não é uma ação
        // destrutiva, não precisa de mais um toque só pra continuar.
        if (modoAcesso === 'inicial') {
          setCarregandoLogin(false);
          setModoAcesso('cadastro');
          return;
        }

        // Se ele está na tela de "Cadastrar", validamos Nome e Telefone
        if (!nome.trim() || !telefone.trim()) {
          setCarregandoLogin(false);
          return showAlert(
            "Dados Incompletos",
            "Para realizar seu primeiro cadastro, precisamos do seu Nome e WhatsApp."
          );
        }

        // TRATAMENTO DO TELEFONE: Remove máscara e garante o 55
        let telefoneLimpo = telefone.replace(/\D/g, '');
        if (telefoneLimpo.length > 0 && !telefoneLimpo.startsWith('55')) {
          telefoneLimpo = '55' + telefoneLimpo;
        }

        const novoId = `cliente_${Date.now()}`;

        const novoUsuario = {
          cpf: cpfLimpo,
          nome: nome.trim(),
          telefone: telefoneLimpo,
          endereco: endereco || '',
          pontos: 0,
          criadoEm: firebase.firestore.Timestamp.now(),
        };

        // Grava no Firebase
        await db.collection('usuarios_app').doc(novoId).set(novoUsuario);

        // Salva localmente
        await storageSet('user_id', novoId);
        await salvarCacheLocal(novoUsuario);

        setUsuarioId(novoId);
        setNome(novoUsuario.nome);
        setTelefone(novoUsuario.telefone);
        setEstaCadastrado(true);

        showAlert("Sucesso!", "Seu cadastro foi realizado com sucesso.");
      }
    } catch (error) {
      console.error("Erro no Login/Cadastro:", error);
      showAlert("Erro", "Não foi possível conectar ao servidor.");
    } finally {
      setCarregandoLogin(false);
    }
  };

  const getCorStatus = (status: any) => {
    switch (status) {
      case 'AGUARDANDO_PIX':
      case 'PENDENTE_VALIDACAO':
      case 'PENDENTE_PREPARO': return '#f39c12'; // Laranja
      case 'EM_PREPARO': return '#3498db';      // Azul
      case 'PRONTO_PARA_ENTREGA': return BRAND_GREEN; // Verde
      case 'SAIU_PARA_ENTREGA': return '#8e44ad'; // Roxo (destaque: a caminho)
      case 'CONCLUIDO': return '#27ae60';       // Verde escuro
      case 'CANCELADO': return '#e74c3c';       // Vermelho
      default: return '#95a5a6';                // Cinza
    }
  };

  // --- FUNÇÃO PARA ENVIAR MENSAGEM PARA A SOFIA ---

  // --- COMPONENTE VITRINE (HOME) ---

  if (carregando) return <ActivityIndicator size="large" color={BRAND_GREEN} style={{ flex: 1 }} />;

  // Tela de login/cadastro por CPF — reutilizada apenas nas abas que exigem
  // conta (Pedidos, Perfil, Sacola ao finalizar). A aba Início (cardápio)
  // nunca exige login, pra não bloquear a navegação de quem só quer olhar
  // o cardápio (exigência da Apple, guideline 5.1.1(v)).
  const telaLogin = (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1, backgroundColor: corMarca }}>
      <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center' }}>
        <View style={styles.containerCentro}>
          <View style={styles.cardCadastro}>
            {usaLogotipo && appCfg.logoUrl ? (
              // Logo configurável (Marketing > Identidade no painel) substitui a
              // logo fixa abaixo — mostrar as duas juntas duplicava a marca na tela.
              <Image source={{ uri: appCfg.logoUrl }} style={styles.marcaLogoLogin} contentFit="contain" />
            ) : (
              <>
                <Image source={BRAND_LOGO} style={styles.logoLogin} contentFit="contain" />
                <Text style={[styles.tituloCadastro, estiloFonteMarca, { fontSize: tamanhoFonteMarca }]}>{nomeAppExibicao}</Text>
              </>
            )}

            {/* --- ESTADO 1: SÓ O CPF (decide sozinho se é login ou cadastro) --- */}
            {modoAcesso === 'inicial' && (
              <View>
                <Text style={styles.label}>DIGITE SEU CPF</Text>
                <TextInput
                  style={styles.inputVisivel}
                  placeholder="000.000.000-00"
                  keyboardType="numeric"
                  value={cpf}
                  onChangeText={setCpf}
                  maxLength={11}
                />
                <TouchableOpacity style={[styles.btnCadastroLargo, { backgroundColor: corMarca, marginTop: 20 }]} onPress={verificarOuCadastrar}>
                  <Text style={styles.btnTxtBranco}>Continuar 🚀</Text>
                </TouchableOpacity>
              </View>
            )}

            {/* --- ESTADO 2: CPF NOVO — completa nome/WhatsApp pra cadastrar --- */}
            {modoAcesso === 'cadastro' && (
              <View>
                <Text style={{ textAlign: 'center', marginBottom: 15, color: '#666' }}>
                  Primeira vez por aqui! Só mais alguns dados pra criar sua conta:
                </Text>

                <Text style={styles.label}>CPF</Text>
                <TextInput style={styles.inputVisivel} placeholder="000.000.000-00" keyboardType="numeric" value={cpf} onChangeText={setCpf} maxLength={11} />

                <Text style={[styles.label, { marginTop: 15 }]}>NOME COMPLETO</Text>
                <TextInput style={styles.inputVisivel} placeholder="Ex: João Silva" value={nome} onChangeText={setNome} />

                <Text style={[styles.label, { marginTop: 15 }]}>WHATSAPP</Text>
                <TextInput
                  style={styles.inputVisivel}
                  placeholder="(00) 00000-0000"
                  keyboardType="phone-pad"
                  value={aplicarMascaraTelefone(telefone)}
                  onChangeText={(t) => setTelefone(aplicarMascaraTelefone(t))}
                  maxLength={15}
                />

                <TouchableOpacity style={[styles.btnCadastroLargo, { backgroundColor: corMarca, marginTop: 20 }]} onPress={verificarOuCadastrar}>
                  <Text style={styles.btnTxtBranco}>Criar minha conta ⭐</Text>
                </TouchableOpacity>

                <TouchableOpacity onPress={() => setModoAcesso('inicial')} style={{ marginTop: 15 }}>
                  <Text style={{ textAlign: 'center', color: '#999' }}>Voltar</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );

  return (
    <View style={{ flex: 1, backgroundColor: '#fff' }}>
      <StatusBar barStyle="dark-content" />

      <View style={{ flex: 1 }}>
          {/* --- CONTEÚDO DAS ABAS --- */}
          <View style={{ flex: 1, paddingBottom: 0 }}>
            {abaAtiva === 'home' && (
              <SecaoHome
                produtosFiltrados={produtosFiltrados}
                nome={nome}
                busca={busca}
                setBusca={setBusca}
                executarBusca={executarBusca}
                adicionarAoCarrinho={adicionarAoCarrinho}
                insets={insets}
                styles={styles}
                pontosPorReal={Number(appCfg.pontosPorReal) || 0}
                fidelidadeAtiva={appCfg.fidelidadeAtiva !== false}
                nomeApp={nomeAppExibicao}
                corMarca={corMarca}
                usaLogotipo={usaLogotipo}
                logoUrl={appCfg.logoUrl}
                estiloFonteMarca={estiloFonteMarca}
                tamanhoFonteMarca={tamanhoFonteMarca}
                bannerAtivo={appCfg.bannerAtivo}
                bannerTexto={appCfg.bannerTexto}
                bannerCor={appCfg.bannerCor}
                destaques={destaquesResolvidos}
                promocoes={promocoesAtivas}
                heroUrl={heroUrl}
                corFundo={corFundoVitrine}
                colunasVitrine={Number(appCfg.vitrineColunas) || 1}
                tamanhoImagemVitrine={appCfg.vitrineImagem || 'media'}
                lojaFechada={lojaFechada}
                horarioTexto={horarioTexto}
                categorias={categoriasDisponiveis}
                categoriaAtiva={categoriaAtiva}
                setCategoriaAtiva={setCategoriaAtiva}
              />
            )}

            {abaAtiva === 'chat' && (
              <View style={{ flex: 1 }}>
                <Text style={{ color: '#999', textAlign: 'center', marginTop: 20 }}>Chat em desenvolvimento</Text>
              </View>
            )}

            {abaAtiva === 'pedidos' && (
              !estaCadastrado ? telaLogin : (
              <SecaoPedidos
                meusPedidos={meusPedidos}
                insets={insets}
                styles={styles}
                getCorStatus={getCorStatus}
                onVerPix={(codigo) => {
                  setPixCopiaECola(codigo);
                  setModalPixVisivel(true);
                }}
                tempoEstimadoEntrega={tempoEstimadoEntrega}
                tempoEstimadoRetirada={tempoEstimadoRetirada}
              />
              )
            )}

            {abaAtiva === 'perfil' && (
              !estaCadastrado ? telaLogin :
              <SecaoPerfil
                nome={nome}
                telefone={telefone}
                endereco={endereco}
                usuarioId={usuarioId}
                styles={styles}
                setNome={setNome}
                setTelefone={setTelefone}
                cpf={cpf}
                setCpf={setCpf}
                pontosPerfil={pontosPerfil}
                valorPorPonto={valorPorPonto}
                corMarca={corMarca}
                onExcluirConta={() => {
                  showAlert(
                    "Excluir conta",
                    "Seus dados pessoais (nome, CPF, telefone, endereço) serão apagados e seus pontos de fidelidade serão perdidos. Essa ação não pode ser desfeita. Deseja continuar?",
                    [
                      { text: "Cancelar", style: "cancel" },
                      {
                        text: "Excluir",
                        style: "destructive",
                        onPress: async () => {
                          try {
                            // Anonimiza em vez de apagar o documento: pedidos antigos
                            // continuam referenciando o id (registro fiscal/financeiro).
                            if (usuarioId) {
                              await db.collection('usuarios_app').doc(usuarioId).update({
                                nome: 'Conta excluída',
                                cpf: firebase.firestore.FieldValue.delete(),
                                telefone: '',
                                endereco: '',
                                pontos: 0,
                                excluidoEm: firebase.firestore.Timestamp.now(),
                              });
                            }
                            await storageDelete('user_id');
                            await storageDelete('user_phone');
                            await storageDelete('dados_usuario');
                            await storageDelete('dados_cartao');
                            setUsuarioId(undefined);
                            setEstaCadastrado(false);
                            setNome('');
                            setTelefone('');
                            setEndereco('');
                            setCpf('');
                            setCarrinho([]);
                            setAbaAtiva('home');
                            showAlert("Conta excluída", "Seus dados foram apagados.");
                          } catch (e) {
                            console.error("Erro ao excluir conta", e);
                            showAlert("Erro", "Não foi possível excluir agora. Verifique sua conexão e tente de novo.");
                          }
                        }
                      }
                    ]
                  );
                }}
                onSair={async () => {
                  showAlert(
                    "Sair",
                    "Deseja realmente sair da conta?",
                    [
                      { text: "Cancelar", style: "cancel" },
                      {
                        text: "Sair",
                        style: "destructive",
                        onPress: async () => {
                          await storageDelete('user_id');
                          await storageDelete('user_phone');
                          setUsuarioId(undefined);
                          setEstaCadastrado(false);
                          setNome('');
                          setTelefone('');
                          setEndereco('');
                          setCarrinho([]);
                          setAbaAtiva('home');
                        }
                      }
                    ]
                  );
                }}
              />
            )}

            {abaAtiva === 'sacola' && (
              !estaCadastrado ? telaLogin :
              <SecaoSacola
                carrinho={carrinho}
                setCarrinho={setCarrinho}
                nome={nome}
                setNome={setNome}
                telefone={telefone}
                setTelefone={setTelefone}
                cpf={cpf}
                endereco={endereco}
                setEndereco={setEndereco}
                observacao={observacao}
                setObservacao={setObservacao}
                bairro={bairro}
                setBairro={setBairro}
                bairrosEntrega={bairrosEntrega}
                taxaEntrega={taxaEntrega}
                metodoPagamento={metodoPagamento}
                setMetodoPagamento={setMetodoPagamento}
                tipoEntrega={tipoEntrega}
                setTipoEntrega={setTipoEntrega}
                calcularTotal={calcularTotal}
                verificarOuCadastrar={verificarOuCadastrar}
                carregandoLogin={carregandoLogin}
                setCarregandoLogin={setCarregandoLogin}
                insets={insets}
                styles={styles}
                usuarioId={usuarioId}
                setAbaAtiva={setAbaAtiva}
                finalizarPedido={finalizarPedido}
                processarPagamentoAPI={processarPagamentoAPI}
                setModalCartaoVisivel={setModalCartaoVisivel}
                setModalVisivel={setModalVisivel}
                setStatusPagamento={setStatusPagamento}
                processarPagamentoPix={processarPagamentoPix}
                tecladoVisivel={tecladoVisivel}
                cupom={cupom}
                setCupom={setCupom}
                aplicarCupom={aplicarCupom}
                cupomAplicado={cupomAplicado}
                calcularSubtotal={calcularSubtotal}
                calcularDesconto={calcularDesconto}
                corMarca={corMarca}
                usarPontos={usarPontos}
                setUsarPontos={setUsarPontos}
                podeResgatar={podeResgatar}
                pontosPerfil={pontosPerfil}
                calcularDescontoResgate={calcularDescontoResgate}
                pontosResgatados={usarPontos ? pontosUsados() : 0}
                pontosACreditar={pontosDoPedido(carrinho)}
                dicaResgatePontos={dicaResgatePontos}
                lojaFechada={lojaFechada}
                horarioTexto={horarioTexto}
              />
            )}
          </View>
      </View>

      <View style={[
        styles.tabBar,
        {
          backgroundColor: corMarca,
          paddingBottom: insets.bottom > 20 ? insets.bottom : 10,
          height: insets.bottom > 20 ? 60 + insets.bottom : 65,
        }
      ]}>
        <TouchableOpacity style={styles.tabItem} onPress={() => setAbaAtiva('home')}>
          <Ionicons
            name={abaAtiva === 'home' ? 'home' : 'home-outline'}
            size={22}
            color={abaAtiva === 'home' ? '#fff' : 'rgba(255,255,255,0.65)'}
          />
          <Text style={{ fontSize: 10, color: abaAtiva === 'home' ? '#fff' : 'rgba(255,255,255,0.65)', fontWeight: 'bold' }}>Início</Text>
        </TouchableOpacity>


        <TouchableOpacity style={styles.tabItem} onPress={() => setAbaAtiva('pedidos')}>
          <Ionicons
            name={abaAtiva === 'pedidos' ? 'receipt' : 'receipt-outline'}
            size={22}
            color={abaAtiva === 'pedidos' ? '#fff' : 'rgba(255,255,255,0.65)'}
          />
          <Text style={{ fontSize: 10, color: abaAtiva === 'pedidos' ? '#fff' : 'rgba(255,255,255,0.65)', fontWeight: 'bold' }}>Pedidos</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.tabItem} onPress={() => setAbaAtiva('perfil')}>
          <Ionicons
            name={abaAtiva === 'perfil' ? 'person' : 'person-outline'}
            size={22}
            color={abaAtiva === 'perfil' ? '#fff' : 'rgba(255,255,255,0.65)'}
          />
          <Text style={[styles.tabTxt, { color: abaAtiva === 'perfil' ? '#fff' : 'rgba(255,255,255,0.65)' }]}>Você</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.tabItem} onPress={() => setAbaAtiva('sacola')}>
          <View>
            <Ionicons
              name={abaAtiva === 'sacola' ? 'bag' : 'bag-outline'}
              size={22}
              color={abaAtiva === 'sacola' ? '#fff' : 'rgba(255,255,255,0.65)'}
            />
            {/* Este círculo vermelho avisa quantos itens tem */}
            {carrinho.length > 0 && (
              <View style={styles.badge}>
                <Text style={styles.badgeTxt}>{carrinho.length}</Text>
              </View>
            )}
          </View>
          <Text style={[styles.tabTxt, { color: abaAtiva === 'sacola' ? '#fff' : 'rgba(255,255,255,0.65)' }]}>
            Sacola
          </Text>
        </TouchableOpacity>
      </View>
      <Modal
        visible={modalVisivel}
        transparent={true}
        animationType="slide"
        onRequestClose={() => setModalVisivel(false)}
      >
        <View style={styles.overlayModal}>
          <View style={[styles.cardModal, { paddingBottom: 20 + (insets.bottom > 0 ? insets.bottom : 12), alignItems: 'center' }]}>
            <Text style={{ fontSize: 50 }}>
              {statusPagamento === 'sucesso' ? '✅' : '❌'}
            </Text>

            <Text style={styles.tituloModal}>
              {statusPagamento === 'sucesso' ? 'Pedido Confirmado!' : 'Ops, algo deu errado'}
            </Text>

            <Text style={styles.textoModal}>
              {statusPagamento === 'sucesso'
                ? 'Pedido concluído com sucesso! Acompanhe tudo na aba Pedidos.'
                : 'Não conseguimos processar seu pagamento. Tente novamente ou escolha outra forma.'}
            </Text>

            <TouchableOpacity
              style={[styles.btnModal, { backgroundColor: statusPagamento === 'sucesso' ? BRAND_GREEN : BRAND_GREEN }]}
              onPress={() => {
                setModalVisivel(false);
                if (statusPagamento === 'sucesso') setAbaAtiva('pedidos');
              }}
            >
              <Text style={{ color: '#fff', fontWeight: 'bold' }}>Entendido</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
      <Modal
        visible={modalCartaoVisivel}
        transparent={true}
        animationType="slide"
        onRequestClose={() => setModalCartaoVisivel(false)}
      >
        {/* O KeyboardAvoidingView aqui garante que o modal suba quando o teclado abrir */}
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={{ flex: 1 }}
        >
          <View style={styles.overlayModal}>
            <View style={[styles.cardModal, { width: '90%', maxHeight: '85%' }]}>

              {/* ScrollView permite que você arraste para ver os campos escondidos */}
              <ScrollView
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{ alignItems: 'center', paddingBottom: 20 + (insets.bottom > 0 ? insets.bottom : 12) }}
                style={{ width: '100%' }}
              >
                <Text style={styles.tituloModal}>Dados do Cartão</Text>

                <Text style={[styles.label, { marginTop: 15 }]}>NÚMERO DO CARTÃO</Text>
                <TextInput
                  style={styles.inputVisivel}
                  placeholder="0000 0000 0000 0000"
                  keyboardType="numeric"
                  maxLength={19}
                  value={dadosCartao.numero}
                  onChangeText={(t) => {
                    const d = t.replace(/\D/g, '').slice(0, 16);
                    const fmt = d.replace(/(\d{4})(?=\d)/g, '$1 ');
                    setDadosCartao({ ...dadosCartao, numero: fmt });
                  }}
                />

                <Text style={styles.label}>NOME NO CARTÃO</Text>
                <TextInput
                  style={styles.inputVisivel}
                  placeholder="Como está no cartão"
                  value={dadosCartao.nomeTitular}
                  onChangeText={(t) => setDadosCartao({ ...dadosCartao, nomeTitular: t })}
                />

                <Text style={styles.label}>CPF DO TITULAR</Text>
                <TextInput
                  style={styles.inputVisivel}
                  placeholder="000.000.000-00"
                  keyboardType="numeric"
                  maxLength={14}
                  value={dadosCartao.cpf || cpf}
                  onChangeText={(t) => {
                    const d = t.replace(/\D/g, '').slice(0, 11);
                    const fmt = d
                      .replace(/(\d{3})(\d)/, '$1.$2')
                      .replace(/(\d{3})(\d)/, '$1.$2')
                      .replace(/(\d{3})(\d{1,2})$/, '$1-$2');
                    setDadosCartao({ ...dadosCartao, cpf: fmt });
                  }}
                />

                <View style={{ flexDirection: 'row', justifyContent: 'space-between', width: '100%' }}>
                  <View style={{ width: '48%' }}>
                    <Text style={styles.label}>VALIDADE</Text>
                    <TextInput
                      style={styles.inputVisivel}
                      placeholder="MM/AA"
                      keyboardType="numeric"
                      maxLength={5}
                      value={dadosCartao.validade}
                      onChangeText={(t) => {
                        const d = t.replace(/\D/g, '').slice(0, 4);
                        const fmt = d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
                        setDadosCartao({ ...dadosCartao, validade: fmt });
                      }}
                    />
                  </View>
                  <View style={{ width: '48%' }}>
                    <Text style={styles.label}>CVV</Text>
                    <TextInput
                      style={styles.inputVisivel}
                      placeholder="123"
                      keyboardType="numeric"
                      maxLength={4}
                      value={dadosCartao.cvv}
                      onChangeText={(t) => setDadosCartao({ ...dadosCartao, cvv: t.replace(/\D/g, '') })}
                    />
                  </View>
                </View>

                <TouchableOpacity
                  onPress={() => setSalvarCartao(!salvarCartao)}
                  style={{
                    marginTop: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                    padding: 12, borderWidth: 1, borderColor: salvarCartao ? BRAND_GREEN : '#ddd',
                    borderRadius: 8, backgroundColor: salvarCartao ? '#eafaf1' : '#fff', width: '100%'
                  }}
                >
                  <Text style={{ fontWeight: '600', color: '#2d3436' }}>💳 Salvar dados do cartão</Text>
                  <Text style={{ fontWeight: 'bold', color: salvarCartao ? BRAND_GREEN : '#999' }}>
                    {salvarCartao ? 'Ativado ✓' : 'Desativado'}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.btnModal, { backgroundColor: BRAND_GREEN, marginTop: 15, width: '100%', alignItems: 'center' }]}
                  onPress={() => {
                    setModalCartaoVisivel(false);
                    processarPagamentoAPI(dadosCartao);
                  }}
                >
                  <Text style={{ color: '#fff', fontWeight: 'bold', fontSize: 16 }}>Pagar Agora</Text>
                </TouchableOpacity>

                <TouchableOpacity onPress={() => setModalCartaoVisivel(false)} style={{ marginTop: 20 }}>
                  <Text style={{ color: '#999' }}>Cancelar e Voltar</Text>
                </TouchableOpacity>
              </ScrollView>

            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* MODAL PIX */}
      <Modal
        visible={modalPixVisivel}
        transparent={true}
        animationType="fade"
        onRequestClose={() => setModalPixVisivel(false)}
      >
        <View style={styles.overlayModal}>
          <View style={[styles.cardPix, { paddingBottom: 20 + (insets.bottom > 0 ? insets.bottom : 12) }]}>
            <Text style={styles.tituloPix}>Pagamento via PIX</Text>
            <Text style={styles.subtituloPix}>Copie o código abaixo para pagar:</Text>

            <View style={styles.boxCodigo}>
              <Text numberOfLines={3} style={styles.tituloPix}>{pixCopiaECola}</Text>
            </View>

            <TouchableOpacity
              style={styles.btnCopiar}
              onPress={async () => {
                await Clipboard.setStringAsync(pixCopiaECola);
                showAlert("Copiado!", "O código PIX foi copiado para sua área de transferência.");
              }}
            >
              <Text style={{ color: '#fff', fontWeight: 'bold' }}>Copiar Código PIX</Text>
            </TouchableOpacity>

            <Text style={{ marginTop: 16, color: '#555', fontSize: 12, textAlign: 'center' }}>
              Depois de pagar, acompanhe seu pedido na aba Pedidos — ele já está registrado.
            </Text>

            <TouchableOpacity
              onPress={() => {
                setModalPixVisivel(false);
                setAbaAtiva('pedidos');
              }}
              style={{ marginTop: 16 }}
            >
              <Text style={{ color: BRAND_GREEN, fontWeight: 'bold' }}>Já paguei, ver meu pedido</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  // === HEADER / TOPO HOME ===
  topoHome: {
    backgroundColor: BRAND_GREEN,
    paddingBottom: 12,
  },
  promoBanner: {
    backgroundColor: '#0f3d1e',
    paddingVertical: 6,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  promoBannerTxt: {
    color: '#FFD700',
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  headerHome: {
    flexDirection: 'column',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 8,
    backgroundColor: BRAND_GREEN,
  },
  saudacao: { fontSize: 11, color: 'rgba(255,255,255,0.75)', fontWeight: '500', marginTop: 4, textAlign: 'center' },
  logoTexto: {
    fontSize: 32,
    fontWeight: '700',
    fontStyle: 'italic',
    color: '#fff',
    fontFamily: Platform.OS === 'ios' ? 'Snell Roundhand' : 'serif',
  },
  logoSubtexto: {
    fontSize: 11,
    fontWeight: '600',
    color: 'rgba(255,255,255,0.85)',
    letterSpacing: 3,
    marginTop: -2,
  },
  marcaLogoHeader: { height: 44, width: 170 },
  lojaNome: { fontSize: 22, fontWeight: 'bold', color: '#fff' },

  searchContainer: { paddingHorizontal: 16, marginTop: 10 },
  searchBarInterna: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fff',
    borderRadius: 14,
    height: 42,
    elevation: 3,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },

  // Vitrine
  bannerContainer: { margin: 15, height: 120, borderRadius: 15, overflow: 'hidden', backgroundColor: '#000' },
  bannerImg: { width: '100%', height: '100%', opacity: 0.7 },
  bannerTxt: { position: 'absolute', bottom: 10, left: 15, color: '#fff', fontSize: 20, fontWeight: 'bold' },
  secaoTitulo: { fontSize: 17, fontWeight: 'bold', marginLeft: 16, marginTop: 18, marginBottom: 8, color: '#1a1a1a' },
  cardProduto: { flexDirection: 'row', padding: 15, borderBottomWidth: 1, borderColor: '#eee', alignItems: 'center' },
  infoProduto: { flex: 1, paddingRight: 10 },
  nomeProduto: { fontSize: 15, fontWeight: '700', color: '#1a1a1a' },
  precoProduto: { color: BRAND_GREEN, fontWeight: 'bold', fontSize: 15, marginTop: 4 },
  fotoProduto: { width: 80, height: 80, borderRadius: 10 },

  // Pontos fidelidade badge
  seloPontos: {
    backgroundColor: '#FFF9C4',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: '#FBC02D',
  },
  seloPontosTxt: { fontSize: 10, fontWeight: 'bold', color: '#F57F17' },

  // Menu Inferior
  tabBar: {
    flexDirection: 'row',
    backgroundColor: '#fff',
    justifyContent: 'space-around',
    alignItems: 'center',
    elevation: 8,
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: -2 },
  },
  tabItem: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    height: '100%',
  },

  // Gerais e Cadastro
  containerCentro: {
    width: '100%',
    padding: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardCadastro: { backgroundColor: '#fff', padding: 20, borderRadius: 15, elevation: 5 },
  logoLogin: { width: '100%', height: 115, marginBottom: 8 },
  marcaLogoLogin: { width: '100%', height: 60, marginBottom: 12 },
  emojiBoasVindas: { fontSize: 60, textAlign: 'center', marginBottom: 10 },
  tituloCadastro: { fontSize: 22, fontWeight: 'bold', textAlign: 'center', marginBottom: 20 },
  subtituloCadastro: { fontSize: 16, color: '#666', textAlign: 'center', marginBottom: 20 },
  btnRed: { backgroundColor: BRAND_GREEN, padding: 15, borderRadius: 8, marginTop: 20, alignItems: 'center' },
  btnTxt: { color: '#fff', fontWeight: 'bold' },

  // Chat
  balao: { margin: 5, padding: 10, borderRadius: 10, maxWidth: '80%' },
  meuBalao: { alignSelf: 'flex-end', backgroundColor: '#DCF8C6' },
  inputArea: { flexDirection: 'row', padding: 10, borderTopWidth: 1, borderColor: '#eee' },
  inputChat: { flex: 1, backgroundColor: '#f0f0f0', borderRadius: 20, paddingHorizontal: 15 },
  btnEnviar: { marginLeft: 10, backgroundColor: BRAND_GREEN, paddingHorizontal: 20, borderRadius: 20, height: 40, justifyContent: 'center', alignItems: 'center' },

  label: {
    alignSelf: 'flex-start',
    fontSize: 12,
    fontWeight: 'bold',
    color: '#666',
  },
  inputVisivel: {
    width: '100%',
    height: 45,
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 8,
    paddingHorizontal: 15,
    marginTop: 5,
    marginBottom: 15,
    backgroundColor: '#f9f9f9',
    fontSize: 16,
    color: '#111',
  },
  btnTxtBranco: {
    color: '#fff',
    fontWeight: 'bold',
    fontSize: 18
  },
  btnCadastroLargo: {
    backgroundColor: BRAND_GREEN,
    padding: 15,
    borderRadius: 8,
    marginTop: 20,
    alignItems: 'center'
  },
  cardProdutoHorizontal: {
    flexDirection: 'row',
    padding: 14,
    backgroundColor: '#fff',
    alignItems: 'center',
    borderRadius: 16,
    marginHorizontal: 16,
    marginBottom: 12,
    elevation: 3,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
  },
  fotoProdutoEsquerda: {
    width: 88,
    height: 88,
    borderRadius: 12,
    marginRight: 13,
  },
  chipsContainer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    gap: 10,
  },
  chip: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: '#ececec',
    backgroundColor: '#fff',
    elevation: 1,
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
  chipTxt: {
    fontSize: 13,
    fontWeight: '700',
    color: '#555',
  },
  descricaoProduto: {
    fontSize: 12,
    color: '#777',
    marginVertical: 3,
    lineHeight: 17,
  },
  btnAdicionar: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: BRAND_GREEN,
    width: 35,
    height: 35,
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center'
  },
  btnAdicionarTxt: { color: BRAND_GREEN, fontSize: 20, fontWeight: 'bold' },
  cardGrade: {
    marginBottom: 12,
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 10,
    elevation: 2,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  fotoGrade: { width: '100%', borderRadius: 8, marginBottom: 8 },
  nomeGrade: { fontSize: 13, fontWeight: '700', color: '#1a1a1a' },
  precoGrade: { fontSize: 14, fontWeight: 'bold', color: BRAND_GREEN },
  btnAdicionarGrade: {
    backgroundColor: '#fff',
    borderWidth: 1,
    width: 28,
    height: 28,
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
  },
  heroBannerCaixa: {
    width: '100%',
    height: 190,
    overflow: 'hidden',
    position: 'relative',
  },
  heroBanner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  faixaDestaque: {
    marginTop: 10,
    marginHorizontal: 16,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
  },
  faixaDestaqueTxt: { color: '#fff', fontWeight: '800', fontSize: 14 },
  cardPromocao: {
    borderRadius: 14,
    backgroundColor: '#fff',
    overflow: 'hidden',
    elevation: 3,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowOffset: { width: 0, height: 2 },
    shadowRadius: 6,
  },
  fotoPromocao: { width: '100%', backgroundColor: '#f0f0f0' },
  infoPromocao: { padding: 12 },
  tituloPromocao: { fontSize: 15, fontWeight: '700', color: '#1a1a1a' },
  descricaoPromocao: { fontSize: 13, color: '#7f8c8d', marginTop: 3 },
  fotoDetalheProduto: { width: '100%', height: 240 },
  btnFecharDetalhe: {
    position: 'absolute',
    top: 15,
    right: 15,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#fff',
    justifyContent: 'center',
    alignItems: 'center',
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
  },
  nomeDetalheProduto: { fontSize: 20, fontWeight: 'bold', color: '#1a1a1a' },
  descricaoDetalheProduto: { fontSize: 14, color: '#666', lineHeight: 21, marginTop: 15 },

  // Aba Perfil (Você)
  containerPerfil: { flex: 1, padding: 20, backgroundColor: '#f9f9f9' },
  headerPerfil: { alignItems: 'center', marginBottom: 30 },
  avatar: { width: 80, height: 80, borderRadius: 40, backgroundColor: '#eee', justifyContent: 'center', alignItems: 'center', marginBottom: 10 },
  nomeUsuario: { fontSize: 22, fontWeight: 'bold', color: '#333' },
  infoUsuario: { fontSize: 16, color: '#777' },
  cardInfo: { backgroundColor: '#fff', padding: 15, borderRadius: 10, elevation: 2 },
  labelPerfil: { fontSize: 14, fontWeight: 'bold', color: BRAND_GREEN, marginBottom: 10 },
  valorPerfil: { fontSize: 16, color: '#555', marginBottom: 5 },
  btnSair: { marginTop: 30, alignItems: 'center', padding: 15 },

  tabTxt: { fontSize: 10, fontWeight: 'bold', marginTop: 2 },
  // Sacola de Compras (Carrinho)
  badge: {
    position: 'absolute',
    right: -12,
    top: -5,
    backgroundColor: '#e74c3c',
    borderWidth: 1.5,
    borderColor: '#fff',
    borderRadius: 10,
    width: 18,
    height: 18,
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 10,
  },
  badgeTxt: {
    color: 'white',
    fontSize: 10,
    fontWeight: 'bold'
  },

  // Estilos da Sacola
  headerSimples: { padding: 20, backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#eee' },
  tituloSecao: { fontSize: 20, fontWeight: 'bold', color: '#333' },
  containerVazio: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 40 },
  txtVazio: { fontSize: 16, color: '#999', marginTop: 10, marginBottom: 20 },
  btnVoltar: { backgroundColor: BRAND_GREEN, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 20 },

  cardItemCarrinho: {
    flexDirection: 'row',
    backgroundColor: '#fff',
    padding: 15,
    borderRadius: 12,
    marginBottom: 10,
    alignItems: 'center',
    elevation: 2
  },
  nomeItemCarrinho: { fontSize: 16, fontWeight: 'bold', color: '#444' },
  precoItemCarrinho: { fontSize: 14, color: BRAND_GREEN, fontWeight: 'bold' },
  btnRemover: { padding: 5 },
  stepperCarrinho: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  btnStepper: {
    width: 28, height: 28, borderRadius: 14,
    borderWidth: 1, borderColor: BRAND_GREEN,
    alignItems: 'center', justifyContent: 'center',
  },
  btnStepperTxt: { color: BRAND_GREEN, fontSize: 16, fontWeight: 'bold', lineHeight: 18 },
  qtdStepper: { minWidth: 22, textAlign: 'center', fontSize: 15, fontWeight: 'bold', color: '#444' },

  resumoPedido: {
    backgroundColor: '#FFF',
    paddingHorizontal: 20,
    paddingTop: 15,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    elevation: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -3 },
    shadowOpacity: 0.1,
    shadowRadius: 5,
  },
  btnIrBusca: {
    backgroundColor: BRAND_GREEN,
    paddingHorizontal: 15,
    height: '100%',
    justifyContent: 'center', // Centraliza o texto verticalmente
    alignItems: 'center',     // Centraliza o texto horizontalmente
  },
  btnIrBuscaTxt: {
    color: '#fff',            // Texto Branco
    fontWeight: 'bold',
    fontSize: 14,
  },
  cardPedido: {
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 15,
    marginBottom: 15,
    elevation: 3,
    shadowColor: '#000',
    shadowOpacity: 0.1,
    shadowRadius: 5,
    borderLeftWidth: 5,
    borderLeftColor: BRAND_GREEN, // Cor de destaque da sua marca
  },
  linhaPedido: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  idPedido: { fontWeight: 'bold', fontSize: 14 },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 5,
    color: '#fff',
    fontSize: 10,
    fontWeight: 'bold',
  },

  linhaTotal: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 15 },
  txtTotalLabel: { fontSize: 16, color: '#666' },
  txtTotalValor: { fontSize: 22, fontWeight: 'bold', color: '#333' },
  btnFinalizarPedido: {
    height: 55, // Altura padrão de botão mobile
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    width: '100%',
  },
  btnFinalizarTxt: { color: '#fff', fontSize: 18, fontWeight: 'bold' },

  topoPedido: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 10 },
  dataPedido: { fontSize: 12, color: '#999' },
  badgeStatus: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 5 },
  txtStatus: { color: '#fff', fontSize: 10, fontWeight: 'bold' },
  itensPedido: { fontSize: 14, color: '#333', fontWeight: '500', marginBottom: 10 },
  rodapePedido: { borderTopWidth: 1, borderTopColor: '#eee', paddingTop: 10, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  totalPedido: { fontWeight: 'bold', fontSize: 16, color: '#333' },
  txtMotoboy: { fontSize: 12, color: BRAND_GREEN, fontWeight: 'bold', fontStyle: 'italic' },
  input: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 10,
    paddingHorizontal: 15,
    height: 50,
    fontSize: 16,
    color: '#333',
    marginBottom: 10,
  },

  // Contentor de cada secção (Dados e Pagamento)
  secaoCheckout: {
    backgroundColor: '#fff',
    padding: 16,
    borderRadius: 12,
    marginBottom: 16,
    // Sombra leve para dar profundidade
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 2,
  },
  tituloCheckout: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#333',
    marginBottom: 15,
    borderBottomWidth: 1,
    borderBottomColor: '#f0f0f0',
    paddingBottom: 5,
  },
  // O estilo dos Títulos dos campos (Labels)
  labelInput: {
    fontSize: 13,
    fontWeight: '600',
    color: '#7f8c8d', // Cinza médio
    marginBottom: 5,
    marginTop: 5,
  },
  // O estilo das caixas de texto
  inputCheckout: {
    backgroundColor: '#fdfdfd',
    padding: 12,
    borderRadius: 8,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#e0e0e0',
    fontSize: 15,
    color: '#2c3e50',
  },
  // Grid para os botões de pagamento
  gridPagamento: {
    flexDirection: 'column',
    gap: 10,
  },
  btnPagamento: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 15,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#dcdde1',
    backgroundColor: '#fff',
  },
  btnPagamentoAtivo: {
    borderColor: BRAND_GREEN, // Cor da tua marca
    backgroundColor: '#fff5f4', // Fundo rosado leve
  },
  txtPagamento: {
    fontSize: 15,
    color: '#2f3640',
  },
  txtPagamentoAtivo: {
    color: BRAND_GREEN,
    fontWeight: 'bold',
  },
  containerLogin: {
    flex: 1,
    backgroundColor: BRAND_GREEN,
    padding: 20,
    justifyContent: 'center', // Centraliza o card verticalmente
    alignItems: 'center',
  },
  cardLogin: {
    backgroundColor: '#fff',
    width: '100%',
    borderRadius: 15,
    padding: 20,
    elevation: 5, // Sombra no Android
    shadowColor: '#000', // Sombra no iOS
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 3.84,
  },
  tituloLogin: {
    fontSize: 22,
    fontWeight: 'bold',
    color: '#333',
    textAlign: 'center',
    marginBottom: 20,
  },
  subtituloLogin: {
    fontSize: 16,
    color: '#666',
    textAlign: 'center',
    marginBottom: 20,
  },
  inputEdicao: {
    borderBottomWidth: 1,
    borderBottomColor: '#bdc3c7',
    padding: 5,
    marginBottom: 5,
    color: '#2c3e50',
    width: '80%',
  },
  btnAlterar: {
    padding: 10,
    borderRadius: 8,
    backgroundColor: '#f1f2f6',
  },
  overlayModal: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  cardModal: {
    width: '100%', // Ocupa a largura toda
    backgroundColor: '#fff',
    borderTopLeftRadius: 25,
    borderTopRightRadius: 25,
    padding: 20,
    maxHeight: '90%', // Impede de sumir no topo
    elevation: 10,
  },
  tituloModal: {
    fontSize: 20,
    fontWeight: 'bold',
    marginTop: 15,
    textAlign: 'center',
  },
  textoModal: {
    fontSize: 16,
    color: '#666',
    textAlign: 'center',
    marginVertical: 15,
  },
  btnModal: {
    paddingHorizontal: 30,
    paddingVertical: 12,
    borderRadius: 25,
    marginTop: 10,
  },
  cardPix: {
    backgroundColor: '#fff',
    width: '90%',
    borderRadius: 20,
    padding: 25,
    alignItems: 'center',
  },
  tituloPix: { fontSize: 22, fontWeight: 'bold', color: BRAND_GREEN, marginBottom: 10 },
  subtituloPix: { textAlign: 'center', color: '#666', marginBottom: 20 },
  boxCodigo: {
    backgroundColor: '#f1f2f6',
    padding: 15,
    borderRadius: 10,
    borderStyle: 'dashed',
    borderWidth: 1,
    borderColor: '#bdc3c7',
    width: '100%',
  },
  textoCodigo: { fontSize: 12, color: '#34495e', textAlign: 'center' },
  btnCopiar: {
    backgroundColor: BRAND_GREEN,
    width: '100%',
    padding: 15,
    borderRadius: 10,
    marginTop: 20,
    alignItems: 'center',
  },
  textoBtnCopiar: { color: '#fff', fontWeight: 'bold' },
  btnFecharPix: { marginTop: 15, padding: 10 },

  containerFidelidade: {
    paddingHorizontal: 20,
    marginTop: 10,
    marginBottom: 10,
  },
  cartaoFidelidade: {
    backgroundColor: '#14151a', // grafite escuro, mais moderno que o preto chapado
    borderRadius: 24,
    padding: 22,
    overflow: 'hidden',
    elevation: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    borderWidth: 1.5,
  },
  // Camada decorativa: um círculo grande e translúcido no canto, dando a
  // textura de "brilho" que cartões físicos modernos costumam ter.
  cartaoBrilho: {
    position: 'absolute',
    width: 220,
    height: 220,
    borderRadius: 110,
    backgroundColor: 'rgba(255,255,255,0.04)',
    top: -110,
    right: -60,
  },
  cartaoTopo: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 18,
  },
  cartaoTitulo: {
    color: 'rgba(255,255,255,0.55)',
    fontWeight: '700',
    fontSize: 12,
    letterSpacing: 1.5,
  },
  cartaoChip: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cartaoChipTxt: { fontSize: 14 },
  cartaoConteudo: {
    paddingVertical: 4,
  },
  labelSaldo: { color: 'rgba(255,255,255,0.45)', fontSize: 12, textTransform: 'uppercase', letterSpacing: 1 },
  rowPontos: { flexDirection: 'row', alignItems: 'baseline', marginTop: 4 },
  valorPontosGrandes: { color: '#fff', fontSize: 44, fontWeight: '800', letterSpacing: -1 },
  labelPontosTexto: { fontSize: 18, fontWeight: 'bold', marginLeft: 6 },
  valorEquivalente: { color: 'rgba(255,255,255,0.5)', fontSize: 13, marginTop: 4 },
  cartaoBase: {
    marginTop: 22,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.08)',
    paddingTop: 14,
  },
  cartaoNomeTitular: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 1,
    flexShrink: 1,
    marginRight: 10,
  },
  cartaoSelo: {
    fontSize: 11,
    fontWeight: 'bold',
    letterSpacing: 1,
  },
  botaoSairFlutuante: {
    position: 'absolute', // Retira o botão do fluxo normal do layout
    right: 15,            // Distância da borda direita
    top: 15,              // Distância do topo
    padding: 10,          // Área de toque maior
    zIndex: 10,           // Garante que fique por cima de tudo
  },
  secaoIdentidade: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
  },
  avatarMini: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: '#f0f0f0',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#ddd',
  },
  dadosPrincipais: {
    marginLeft: 15,
    flex: 1,
  },
  nomeIdentidade: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#2c3e50',
  },
  sublabelIdentidade: {
    fontSize: 10,
    color: '#95a5a6',
    textTransform: 'uppercase',
    marginTop: 5,
    fontWeight: 'bold',
  },
  infoIdentidade: {
    fontSize: 14,
    color: '#34495e',
  },
  divisor: {
    height: 1,
    backgroundColor: '#eee',
    marginVertical: 15,
  },
  inputEdicaoIdentidade: {
    borderBottomWidth: 1,
    borderBottomColor: '#3498db',
    paddingVertical: 2,
    fontSize: 14,
    color: '#2c3e50',
  },
  containerBotoesEdicao: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 20,
    gap: 10, // Espaço entre os botões
  },
  btnAcaoIdentidade: {
    paddingVertical: 12,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'transparent',
  },
  btnCancelarEdicao: {
    flex: 1,
    backgroundColor: '#fff5f5',
    borderColor: '#fab1a0',
  },
  idUsuarioMini: { color: '#666', fontSize: 10 },
  badgeVip: { backgroundColor: '#d4af37', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 5 },
  txtVip: { color: '#000', fontSize: 10, fontWeight: 'bold' },
});
