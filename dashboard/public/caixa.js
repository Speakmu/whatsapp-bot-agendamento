// ============================================================
//  CAIXA / PDV — Frente de caixa + operação de caixa
//  Coleções:
//    pedidos          (reusa a existente; vendas de balcão)
//    caixa_sessoes    { status, aberto_em, fechado_em, operador,
//                       fundo_troco, totais{Dinheiro,PIX,Cartao},
//                       total_vendas, qtd_vendas,
//                       suprimentos_total, sangrias_total,
//                       conferencia, diferenca }
//    caixa_movimentos { sessao_id, tipo, valor, forma_pagamento,
//                       descricao, hora, pedido_id, operador }
// ============================================================

document.addEventListener('DOMContentLoaded', () => {
    const firebaseConfig = window.__FIREBASE_CONFIG__;
    if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
    const db = firebase.firestore();
    const auth = firebase.auth();
    const FieldValue = firebase.firestore.FieldValue;

    // Persistência offline: vendas/movimentos feitos sem internet ficam na
    // fila local (IndexedDB) e sincronizam sozinhos quando a conexão volta.
    // O PDV não pode depender de rede contínua para funcionar.
    db.enablePersistence({ synchronizeTabs: true }).catch(err => {
        if (err.code === 'failed-precondition') {
            console.warn('Persistência offline: já ativa em outra aba deste navegador.');
        } else if (err.code === 'unimplemented') {
            console.warn('Persistência offline: navegador sem suporte (IndexedDB).');
        }
    });

    const COL_PEDIDOS = "pedidos";
    const COL_CARDAPIO = "cardapio";
    const COL_SESSOES = "caixa_sessoes";
    const COL_MOVS = "caixa_movimentos";
    const COL_MESAS = "mesas";
    const COL_COMANDAS = "comandas";

    // forma de pagamento (rótulo) -> chave do mapa de totais
    const CHAVE_PAG = { "Dinheiro": "Dinheiro", "PIX": "PIX", "Cartão": "Cartao" };

    // Estado
    let cardapio = [];
    let carrinho = [];        // {id, nome, preco, qtd}
    let formaPagamento = "Dinheiro";
    let sessaoAtual = null;   // {id, ...dados}
    let usuarioEmail = null;
    let unsubMovs = null;
    let comandasPendentes = [];
    let categoriaAtiva = "";  // "" = todas
    let pessoas = 2;          // quantas pessoas dividem a conta (inclui as que já pagaram)
    let linhas = [];          // pessoas que ainda vão pagar: {valor, forma, recebido, troco}
    let dividir = false;      // modo "Dividir conta" ligado
    let contaAtiva = null;    // pedido em aberto carregado no painel de divisão (null = só o carrinho)

    // Emoji de fallback por categoria, pra quando o item não tem imagem
    // cadastrada — não é pra ser "o" ícone certo, só dar uma pista visual
    // rápida no grid touch em vez de um card totalmente em branco.
    const EMOJI_CATEGORIA = {
        pizza: '🍕', pizzas: '🍕', bebida: '🥤', bebidas: '🥤',
        lanche: '🍔', lanches: '🍔', sobremesa: '🍰', sobremesas: '🍰',
        esfiha: '🥙', esfihas: '🥙', combo: '🍽️', combos: '🍽️',
        borda: '🧀', bordas: '🧀', porção: '🍟', porcao: '🍟', porções: '🍟'
    };
    function emojiDoItem(item) {
        const cat = (item.categoria || '').toLowerCase().trim();
        return EMOJI_CATEGORIA[cat] || '🍴';
    }

    const $ = (id) => document.getElementById(id);
    const money = (v) => "R$ " + (Number(v) || 0).toFixed(2).replace('.', ',');
    const escapeHtml = (s) => String(s).replace(/[&<>"]/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    // ---------- Navegação entre abas ----------
    $('tab-pdv').addEventListener('click', () => trocarAba('pdv'));
    $('tab-caixa').addEventListener('click', () => trocarAba('caixa'));
    function trocarAba(qual) {
        $('tab-pdv').classList.toggle('active', qual === 'pdv');
        $('tab-caixa').classList.toggle('active', qual === 'caixa');
        $('view-pdv').classList.toggle('hidden', qual !== 'pdv');
        $('view-caixa').classList.toggle('hidden', qual !== 'caixa');
    }

    // ---------- Autenticação ----------
    auth.onAuthStateChanged((user) => {
        if (!user) { window.location.href = '/login.html'; return; }
        usuarioEmail = user.email || 'operador';
        configurarIndicadorConexao();
        ouvirCardapio();
        ouvirSessaoAberta();
        ouvirComandasPendentes();
        configurarPDV();
        configurarCaixa();
    });

    // ============================================================
    //  INDICADOR DE CONEXÃO / SINCRONIZAÇÃO
    //  O operador precisa saber que está offline (e que não perdeu nada)
    //  em vez de ficar em dúvida e redigitar a venda.
    // ============================================================
    let vendasPendentes = 0;
    function configurarIndicadorConexao() {
        // Anexa dentro de .right (junto com "Caixa: ABERTO"/"Painel") em vez do
        // header direto — no layout mobile o header vira grid de 1 coluna e um
        // filho solto cai numa linha cheia própria, desorganizando o topo.
        const right = document.querySelector('header.top .right');
        if (!right || $('conn-indicador')) return;
        const badge = document.createElement('span');
        badge.id = 'conn-indicador';
        badge.style.cssText = 'font-size:.85rem;padding:5px 10px;border-radius:20px;margin-left:8px;';
        right.appendChild(badge);
        window.addEventListener('online', atualizarIndicadorConexao);
        window.addEventListener('offline', atualizarIndicadorConexao);
        atualizarIndicadorConexao();
    }
    function atualizarIndicadorConexao() {
        const badge = $('conn-indicador');
        if (!badge) return;
        if (navigator.onLine) {
            badge.textContent = vendasPendentes
                ? `🟡 Sincronizando ${vendasPendentes} venda(s)...`
                : '🟢 Online';
            badge.style.background = vendasPendentes ? '#fff6db' : '#e6f9ef';
            badge.style.color = vendasPendentes ? '#8a6d00' : '#1e8e4f';
        } else {
            badge.textContent = '🔴 Offline — vendas continuam sendo registradas';
            badge.style.background = '#fdecea';
            badge.style.color = '#c0392b';
        }
    }

    // ============================================================
    //  CARDÁPIO (PDV)
    // ============================================================
    function ouvirCardapio() {
        db.collection(COL_CARDAPIO).orderBy("categoria").onSnapshot(snap => {
            cardapio = [];
            snap.forEach(doc => cardapio.push({ id: doc.id, ...doc.data() }));
            renderCardapio($('busca-produto').value);
        }, err => console.error("Erro cardápio:", err));
    }

    function renderCategorias() {
        const wrap = $('cat-pills');
        if (!wrap) return;
        const categorias = [...new Set(cardapio.map(i => i.categoria).filter(Boolean))];
        if (!categorias.length) { wrap.innerHTML = ''; return; }
        if (categoriaAtiva && !categorias.includes(categoriaAtiva)) categoriaAtiva = '';
        const pills = ['<button type="button" class="cat-pill' + (categoriaAtiva ? '' : ' active') + '" data-cat="">Todos</button>']
            .concat(categorias.map(c => `<button type="button" class="cat-pill${c === categoriaAtiva ? ' active' : ''}" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`));
        wrap.innerHTML = pills.join('');
        wrap.querySelectorAll('[data-cat]').forEach(btn => btn.onclick = () => {
            categoriaAtiva = btn.dataset.cat;
            renderCardapio($('busca-produto').value);
        });
    }

    // Grid de produtos tocável (em vez de dropdown) — pensado pro monitor touch
    // do caixa: nome + preço grandes, foto do cardápio quando cadastrada
    // (item.imagem_url), tocar no card já adiciona 1 unidade ao carrinho.
    function renderCardapio(filtro = "") {
        const grid = $('produtos-grid');
        if (!grid) return;
        renderCategorias();
        const termo = filtro.trim().toLowerCase();
        const itens = cardapio.filter(i => {
            const nome = (i.nome_exibicao || i.nome || "").toLowerCase();
            const categoria = i.categoria || "";
            if (i.disponivel === false) return false;
            if (categoriaAtiva && categoria !== categoriaAtiva) return false;
            return !termo || nome.includes(termo) || categoria.toLowerCase().includes(termo);
        });
        if (!itens.length) {
            grid.innerHTML = '<div class="empty-state">Nenhum item encontrado.</div>';
            return;
        }
        grid.innerHTML = itens.map(i => {
            const nome = i.nome_exibicao || i.nome || "Item";
            const imagem = i.imagem_url
                ? `<img class="produto-img" src="${i.imagem_url}" alt="" loading="lazy">`
                : `<div class="produto-emoji">${emojiDoItem(i)}</div>`;
            return `<button type="button" class="produto-card" data-produto="${i.id}">
                ${imagem}
                <span class="produto-nome">${escapeHtml(nome)}</span>
                <span class="produto-preco">${money(i.preco)}</span>
            </button>`;
        }).join('');
        grid.querySelectorAll('[data-produto]').forEach(btn => btn.onclick = () => addAoCarrinho(btn.dataset.produto));
    }

    // ============================================================
    //  CARRINHO
    // ============================================================
    function addAoCarrinho(id) {
        if (contaAtiva) { flash("Esta conta já está aberta — saia dela para montar outra venda."); return; }
        const item = cardapio.find(i => i.id === id);
        if (!item) return;
        const existente = carrinho.find(c => c.id === id);
        if (existente) existente.qtd += 1;
        else carrinho.push({
            id,
            nome: item.nome_exibicao || item.nome || "Item",
            preco: Number(item.preco) || 0,
            qtd: 1
        });
        renderCarrinho();
        if (window.matchMedia('(max-width: 700px)').matches) {
            $('cart-itens').scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }
    function mudarQtd(id, delta) {
        if (contaAtiva) return;
        const c = carrinho.find(x => x.id === id);
        if (!c) return;
        c.qtd += delta;
        if (c.qtd <= 0) carrinho = carrinho.filter(x => x.id !== id);
        renderCarrinho();
    }
    function totalCarrinho() { return carrinho.reduce((s, c) => s + c.preco * c.qtd, 0); }

    function renderCarrinho() {
        const wrap = $('cart-itens');
        $('cart-vazio').style.display = carrinho.length ? 'none' : 'block';
        wrap.innerHTML = carrinho.map(c => `
            <div class="cart-item">
                <div class="ci-info">
                    <div class="ci-nome" title="${escapeHtml(c.nome)}">${escapeHtml(c.nome)}</div>
                    <div class="ci-sub">${money(c.preco)} • subtotal ${money(c.preco * c.qtd)}</div>
                </div>
                <div class="qty">
                    <button data-menos="${c.id}">−</button>
                    <span>${c.qtd}</span>
                    <button data-mais="${c.id}">+</button>
                </div>
            </div>`).join('');
        wrap.querySelectorAll('[data-mais]').forEach(b => b.onclick = () => mudarQtd(b.dataset.mais, +1));
        wrap.querySelectorAll('[data-menos]').forEach(b => b.onclick = () => mudarQtd(b.dataset.menos, -1));
        $('cart-total').textContent = money(totalCarrinho());
        atualizarBotaoFinalizar();
        atualizarSplit();
    }

    function configurarPDV() {
        $('busca-produto').addEventListener('input', e => renderCardapio(e.target.value));
        configurarBuscaEComandas();
        $('btn-limpar').addEventListener('click', () => {
            if (contaAtiva) { flash('Conta em aberto: use "Sair desta conta" ou cancele-a na lista de comandas.'); return; }
            carrinho = []; renderCarrinho();
        });
        $('chk-dividir').addEventListener('change', e => { dividir = e.target.checked; if (dividir) { pessoas = 2; linhas = []; } atualizarSplit(); });
        $('split-taxa').addEventListener('input', () => { distribuirIgual(); renderSplit(); });
        $('btn-pessoas-menos').addEventListener('click', () => mudarPessoas(-1));
        $('btn-pessoas-mais').addEventListener('click', () => mudarPessoas(+1));
        $('btn-split-igual').addEventListener('click', () => { distribuirIgual(); renderSplit(); });
        $('btn-split-sair').addEventListener('click', limparPainelConta);
        $('chk-identificar-cliente').addEventListener('change', e => {
            const marcado = e.target.checked;
            $('campo-cliente').classList.toggle('hidden', !marcado);
            if (marcado) {
                $('cliente-nome').focus();
            } else {
                // Some o campo sem apagar o texto -- se o operador marcar de novo
                // (ex.: clicou sem querer), o nome digitado continua ali.
            }
        });
        $('pag-grid').querySelectorAll('.pag-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                $('pag-grid').querySelectorAll('.pag-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                formaPagamento = btn.dataset.pag;
                atualizarTipoCartaoVisivel();
                renderComandasPendentes();
                atualizarSplit();
            });
        });
        $('btn-finalizar').addEventListener('click', finalizarVenda);
        // Modo manual: fica ligado até desligar, e é lembrado neste navegador.
        try { $('chk-manual').checked = localStorage.getItem('caixa_modo_manual') === '1'; } catch (_) {}
        $('btn-manual').addEventListener('click', () => {
            $('chk-manual').checked = !$('chk-manual').checked;
            try { localStorage.setItem('caixa_modo_manual', $('chk-manual').checked ? '1' : '0'); } catch (_) {}
            atualizarTipoCartaoVisivel();
        });
        atualizarTipoCartaoVisivel();
    }

    function atualizarBotaoFinalizar() {
        const btn = $('btn-finalizar');
        const podeVender = sessaoAtual && carrinho.length > 0;
        btn.disabled = !podeVender;
        btn.textContent = !sessaoAtual
            ? 'Abra o caixa para vender'
            : (carrinho.length ? `Finalizar venda • ${money(totalCarrinho())}` : 'Finalizar venda');
    }

    function ouvirComandasPendentes() {
        db.collection(COL_PEDIDOS)
            .where("status", "==", "AGUARDANDO_PAGAMENTO")
            .onSnapshot(snap => {
                comandasPendentes = [];
                snap.forEach(doc => {
                    const data = doc.data();
                    // MESA = comanda de mesa fechada pedindo pagamento. BALCAO só entra
                    // quando é conta dividida em andamento (balcão comum nunca fica
                    // aguardando aqui). TOTEM não aparece mais aqui: cartão e PIX são
                    // confirmados automaticamente pelo webhook, sem passar pelo caixa.
                    if (data.origem === "MESA" || (data.origem === "BALCAO" && data.conta_dividida)) comandasPendentes.push({ id: doc.id, ...data });
                });
                if (contaAtiva) {
                    const atual = comandasPendentes.find(c => c.id === contaAtiva.id);
                    if (atual) contaAtiva = { ...atual };
                    else if (snap.metadata && !snap.metadata.fromCache) { flash("Esta conta foi encerrada em outro lugar."); limparPainelConta(); }
                }
                comandasPendentes.sort((a, b) => Number(a.mesa_numero || 0) - Number(b.mesa_numero || 0));
                renderComandasPendentes();
            }, err => console.error("Erro comandas pendentes:", err));
    }

    // Busca vira ícone (some o input pra sobrar tela pro cardápio) e o
    // ícone de comandas abre a lista num modal — antes ela ficava fixa
    // ocupando espaço no painel "Venda rápida" o tempo todo, mesmo vazia.
    function configurarBuscaEComandas() {
        const btnBusca = $('btn-toggle-busca');
        const inputBusca = $('busca-produto');
        const headProdutos = $('produtos-panel-head');
        if (btnBusca && inputBusca) {
            btnBusca.addEventListener('click', () => {
                const abrindo = inputBusca.classList.contains('hidden');
                inputBusca.classList.toggle('hidden', !abrindo);
                btnBusca.classList.toggle('active', abrindo);
                if (headProdutos) headProdutos.classList.toggle('buscando', abrindo);
                if (abrindo) {
                    inputBusca.focus();
                } else {
                    inputBusca.value = '';
                    renderCardapio('');
                }
            });
        }

        const modal = $('comandas-modal');
        const abrirModal = () => modal && modal.classList.remove('hidden');
        const fecharModal = () => modal && modal.classList.add('hidden');
        const btnComandas = $('btn-comandas');
        if (btnComandas) btnComandas.addEventListener('click', abrirModal);
        const fechar = $('fechar-comandas-modal');
        if (fechar) fechar.addEventListener('click', fecharModal);
        const backdrop = $('comandas-modal-backdrop');
        if (backdrop) backdrop.addEventListener('click', fecharModal);
    }

    function renderComandasPendentes() {
        const lista = $('mesa-pendentes-lista');
        const total = $('mesa-pendentes-total');
        const badge = $('comandas-badge');
        if (!lista) return;
        if (total) {
            total.textContent = `${comandasPendentes.length} ${comandasPendentes.length === 1 ? 'aberta' : 'abertas'}`;
        }
        if (badge) {
            badge.textContent = String(comandasPendentes.length);
            badge.classList.toggle('hidden', !comandasPendentes.length);
        }
        if (!comandasPendentes.length) {
            lista.innerHTML = '<div class="empty-state">Nenhum pedido enviado ao caixa.</div>';
            return;
        }
        lista.innerHTML = comandasPendentes.map(p => {
            const qtd = (p.itens || []).reduce((s, i) => s + (Number(i.quantidade || i.qtd) || 0), 0);
            const itensHtml = (p.itens || []).map(i => {
                const itemQtd = Number(i.quantidade || i.qtd) || 1;
                const nome = i.nome_exibicao || i.nome || 'Item';
                // Item de mesa: i.preco é o preço unitário. Item de totem
                // (totem.js) grava os dois: preco_unitario (unitário de
                // verdade) e preco já multiplicado pela quantidade — usar
                // i.preco direto aqui duplicava a conta pro totem.
                const precoUnitario = i.preco_unitario != null ? Number(i.preco_unitario) : (Number(i.preco) || 0);
                const subtotal = precoUnitario * itemQtd;
                return `<li><span>${itemQtd}x ${escapeHtml(nome)}</span><strong>${money(subtotal)}</strong></li>`;
            }).join('');
            const disabled = sessaoAtual ? '' : 'disabled';
            const label = sessaoAtual ? 'Receber' : 'Abra o caixa';
            const rotulo = escapeHtml(rotuloPedido(p));
            const parcial = !!p.conta_dividida && PagamentosPedido.doPedido(p).length > 0;
            const saldoAberto = PagamentosPedido.saldo(p);
            const soDividida = p.origem === 'BALCAO' || parcial; // não dá para receber "inteira" uma conta que já tem parte paga
            return `<div class="mesa-pendente">
                <div class="linha-topo">
                    <span class="mesa-num">${rotulo}</span>
                    <span class="valor">${money(p.valor_total)}</span>
                </div>
                <div class="meta">${qtd} item(ns) na comanda${parcial ? ` • <strong>pago ${money(Number(p.valor_total) - saldoAberto)} • falta ${money(saldoAberto)}</strong>` : ''}</div>
                <details class="mesa-itens">
                    <summary>Ver itens</summary>
                    <ul>${itensHtml || '<li><span>Sem itens listados</span><strong>R$ 0,00</strong></li>'}</ul>
                </details>
                <div class="acoes-mini">
                    ${soDividida ? '' : `<select class="mesa-pagamento" data-pag-mesa="${p.id}" ${disabled}>
                        <option value="Dinheiro">Dinheiro</option>
                        <option value="PIX">PIX</option>
                        <option value="Cartão">Cartão</option>
                    </select>
                    <button data-receber-mesa="${p.id}" ${disabled}>${label}</button>`}
                    <button data-dividir-mesa="${p.id}" ${disabled} style="background:#2f6fed;">${parcial ? 'Continuar divisão' : 'Dividir'}</button>
                    <button class="btn-cancelar-mesa" data-cancelar-mesa="${p.id}">Cancelar</button>
                </div>
            </div>`;
        }).join('');
        lista.querySelectorAll('[data-dividir-mesa]').forEach(btn => {
            btn.addEventListener('click', () => carregarConta(btn.dataset.dividirMesa));
        });
        lista.querySelectorAll('[data-cancelar-mesa]').forEach(btn => {
            btn.addEventListener('click', () => cancelarComandaPendente(btn.dataset.cancelarMesa));
        });
        lista.querySelectorAll('[data-receber-mesa]').forEach(btn => {
            btn.addEventListener('click', () => {
                const linha = btn.closest('.mesa-pendente');
                const select = linha ? linha.querySelector('[data-pag-mesa]') : null;
                receberComandaMesa(btn.dataset.receberMesa, select ? select.value : 'Dinheiro');
            });
        });
    }

    async function receberComandaMesa(pedidoId, formaRecebimento = "Dinheiro") {
        if (!sessaoAtual) { alert("Abra o caixa para receber comandas."); return; }
        const pedido = comandasPendentes.find(p => p.id === pedidoId);
        if (!pedido) return;
        if (pedido.conta_dividida && PagamentosPedido.doPedido(pedido).length) { alert('Esta conta já tem parte paga: use "Continuar divisão".'); return; }
        const total = Number(pedido.valor_total) || 0;
        const rotulo = `Mesa ${pedido.mesa_numero}`;
        if (!confirm(`Receber ${rotulo}?\nTotal: ${money(total)}\nPagamento: ${formaRecebimento}`)) return;

        const chave = CHAVE_PAG[formaRecebimento] || "Dinheiro";
        const pedidoRef = db.collection(COL_PEDIDOS).doc(pedidoId);
        const movRef = db.collection(COL_MOVS).doc();
        const sessaoRef = db.collection(COL_SESSOES).doc(sessaoAtual.id);
        const batch = db.batch();

        // A comida já foi servida antes de fechar a comanda, então pagar = concluir.
        const statusFinal = 'CONCLUIDO';

        batch.update(pedidoRef, {
            status: statusFinal,
            forma_pagamento: formaRecebimento,
            caixa_sessao_id: sessaoAtual.id,
            pago_em: FieldValue.serverTimestamp()
        });
        batch.set(movRef, {
            sessao_id: sessaoAtual.id,
            tipo: "VENDA",
            valor: total,
            forma_pagamento: formaRecebimento,
            descricao: `Recebimento ${rotulo.toLowerCase()}`,
            pedido_id: pedidoId,
            operador: usuarioEmail,
            hora: FieldValue.serverTimestamp()
        });
        batch.update(sessaoRef, {
            total_vendas: FieldValue.increment(total),
            qtd_vendas: FieldValue.increment(1),
            ["totais." + chave]: FieldValue.increment(total)
        });
        if (pedido.comanda_id) {
            batch.update(db.collection(COL_COMANDAS).doc(pedido.comanda_id), {
                status: "FECHADA",
                forma_pagamento: formaRecebimento,
                caixa_sessao_id: sessaoAtual.id,
                fechada_em: FieldValue.serverTimestamp()
            });
        }
        if (pedido.mesa_id) {
            batch.update(db.collection(COL_MESAS).doc(pedido.mesa_id), {
                status: "LIVRE",
                comanda_id: null,
                pedido_id: null,
                total_atual: 0
            });
        }

        // Não faz "await" no commit: com persistência offline habilitada, a
        // Promise só resolve quando o servidor confirma — offline ela fica
        // pendurada. O efeito é aplicado localmente na hora (cache do
        // Firestore) e a confirmação/erro definitivo do servidor chega depois.
        batch.commit().catch(err => {
            flash(`⚠️ Falha ao sincronizar recebimento da mesa ${pedido.mesa_numero}: ${err.message}`);
        });
        if (window.GestorChefEstoque) {
            window.GestorChefEstoque.baixarDoPedido(db, pedidoId).then(avisarPratosDesativados).catch(() => {});
        }
        flash(`${rotulo} recebida - ${money(total)} (${formaRecebimento})`);
        autoEmitirNFCe(pedidoId, { ...pedido, status: statusFinal, forma_pagamento: formaRecebimento });
    }

    // Cancela uma comanda pendente direto do caixa (cliente foi embora, pedido
    // duplicado, engano etc.) sem precisar voltar em Mesas & Comandas. Não
    // mexe em sessão/movimento de caixa nem emite nota -- é só descartar um
    // pedido que ainda não foi pago.
    async function cancelarComandaPendente(pedidoId) {
        const pedido = comandasPendentes.find(p => p.id === pedidoId);
        if (!pedido) return;
        const rotulo = rotuloPedido(pedido);
        // Conta dividida com parte já recebida: o cancelamento devolve esse dinheiro, lançado como estorno no caixa aberto.
        const recebidos = pedido.conta_dividida ? PagamentosPedido.doPedido(pedido) : [];
        if (recebidos.length) {
            if (!sessaoAtual) { alert('Abra o caixa para cancelar uma conta com pagamentos: a devolução é lançada nele.'); return; }
            const porForma = {};
            recebidos.forEach(x => { porForma[x.forma] = r2((porForma[x.forma] || 0) + x.valor); });
            const linhas = Object.entries(porForma).map(([f, vlr]) => `${f}: ${money(vlr)}`).join('\n');
            if (!confirm(`Cancelar ${rotulo}?\nJá foram recebidos:\n${linhas}\n\nDevolva esse valor aos clientes. O estorno será lançado no caixa.`)) return;
        } else if (!confirm(`Cancelar ${rotulo}? O pedido será descartado sem cobrança.`)) return;

        const batch = db.batch();
        if (recebidos.length) {
            let somaEstorno = 0;
            const porChave = {};
            recebidos.forEach(x => {
                const k = CHAVE_PAG[x.forma] || 'Dinheiro';
                porChave[k] = r2((porChave[k] || 0) + x.valor);
                somaEstorno = r2(somaEstorno + x.valor);
            });
            Object.entries(porChave).forEach(([k, vlr]) => {
                batch.set(db.collection(COL_MOVS).doc(), {
                    sessao_id: sessaoAtual.id, tipo: 'ESTORNO', valor: vlr, forma_pagamento: k === 'Cartao' ? 'Cartão' : k,
                    descricao: `Estorno: conta dividida cancelada (${rotulo})`, pedido_id: pedidoId,
                    operador: usuarioEmail, hora: FieldValue.serverTimestamp()
                });
            });
            const dec = { total_vendas: FieldValue.increment(-somaEstorno) };
            Object.entries(porChave).forEach(([k, vlr]) => { dec['totais.' + k] = FieldValue.increment(-vlr); });
            batch.update(db.collection(COL_SESSOES).doc(sessaoAtual.id), dec);
        }
        batch.update(db.collection(COL_PEDIDOS).doc(pedidoId), {
            status: "CANCELADO",
            conta_aberta: false,
            cancelado_em: FieldValue.serverTimestamp()
        });
        if (pedido.comanda_id) {
            batch.update(db.collection(COL_COMANDAS).doc(pedido.comanda_id), {
                status: "CANCELADA",
                fechada_em: FieldValue.serverTimestamp()
            });
        }
        if (pedido.mesa_id) {
            batch.update(db.collection(COL_MESAS).doc(pedido.mesa_id), {
                status: "LIVRE",
                comanda_id: null,
                pedido_id: null,
                total_atual: 0
            });
        }
        batch.commit().catch(err => {
            flash(`⚠️ Falha ao sincronizar cancelamento de ${rotulo}: ${err.message}`);
        });
        if (contaAtiva && contaAtiva.id === pedidoId) limparPainelConta();
        flash(`${rotulo} cancelada.`);
    }
    // URLs das Cloud Functions que criam a cobrança na maquininha (Point ou Stone).
    // Mesmo projeto/região das outras functions — a base vem de firebase-config.js.
    // O provedor ativo vem de configuracoes/pagamentos.
    const FUNCTIONS_BASE_URL = (window.__CLIENT_CONFIG__ || {}).functionsBaseUrl;
    const CRIAR_COBRANCA_POINT_URL = FUNCTIONS_BASE_URL + "/criarCobrancaPoint";
    const CRIAR_COBRANCA_STONE_URL = FUNCTIONS_BASE_URL + "/criarCobrancaStone";
    const CANCELAR_COBRANCA_POINT_URL = FUNCTIONS_BASE_URL + "/cancelarCobrancaPoint";
    const STATUS_COBRANCA_POINT_URL = FUNCTIONS_BASE_URL + "/statusCobrancaPoint";
    let provedorPagamentoCartao = "mercadopago";
    let maquininhaAtiva = true;
    let pointTipoCartao = "credito";
    let pointApi = "legacy";

    // Na Orders API o tipo (crédito/débito) vai pronto para a máquina; o seletor só aparece quando
    // Cartão está escolhido e a config é "quem cobra escolhe".
    function tipoCartaoNoCaixa() {
        return formaPagamento === "Cartão" && maquininhaAtiva && provedorPagamentoCartao !== "stone"
            && pointApi === "orders" && pointTipoCartao === "escolher";
    }
    // "Lançar manual": com a máquina integrada ativa, deixa o operador registrar Cartão/PIX sem acionar
    // a máquina (cobra em outra máquina digitando o valor, ou quando a integrada está indisponível).
    function manualSemMaquina() {
        const chk = document.getElementById('chk-manual');
        return !!(chk && chk.checked);
    }
    function atualizarTipoCartaoVisivel() {
        const wrap = document.getElementById('tipo-cartao-wrap');
        if (wrap) wrap.classList.toggle('hidden', !tipoCartaoNoCaixa() || manualSemMaquina());
        const bm = document.getElementById('btn-manual');
        if (bm) {
            const on = manualSemMaquina();
            bm.setAttribute('aria-pressed', on ? 'true' : 'false');
            bm.style.background = on ? '#e67e22' : '#fff';
            bm.style.color = on ? '#fff' : '#2c3e50';
            bm.style.borderColor = on ? '#e67e22' : '#d5dbe1';
            bm.textContent = on ? '✍️ MODO MANUAL LIGADO — Cartão e PIX NÃO vão para a máquina (toque para desligar)' : '✍️ Lançar manual (sem acionar a máquina)';
        }
        const mw = document.getElementById('manual-wrap');
        if (mw) mw.classList.toggle('hidden', !maquininhaAtiva || dividir); // sem máquina ativa já é tudo manual
        if (dividir && wrap) wrap.classList.add('hidden');
    }

    // A Point exige o tipo do cartão na cobrança. Com a config "quem cobra escolhe",
    // pergunta ao operador antes de acionar a máquina. Devolve 'credito', 'debito' ou null (desistiu).
    function escolherTipoCartao() {
        return new Promise(resolve => {
            const fundo = document.createElement('div');
            fundo.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10000;display:flex;align-items:center;justify-content:center;';
            const caixa = document.createElement('div');
            caixa.style.cssText = 'background:#fff;border-radius:14px;padding:22px;min-width:280px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.35);';
            const titulo = document.createElement('div');
            titulo.textContent = 'Cartão de crédito ou débito?';
            titulo.style.cssText = 'font-weight:800;font-size:1.1rem;margin-bottom:16px;color:#2c3e50;';
            caixa.appendChild(titulo);
            const fechar = valor => { fundo.remove(); resolve(valor); };
            [['Crédito', 'credito', '#2c3e50'], ['Débito', 'debito', '#2980b9'], ['Cancelar', null, '#95a5a6']].forEach(([rotulo, valor, cor]) => {
                const b = document.createElement('button');
                b.textContent = rotulo;
                b.style.cssText = `display:block;width:100%;margin-top:8px;padding:12px;border:none;border-radius:9px;color:#fff;font-weight:700;font-size:1rem;cursor:pointer;background:${cor};`;
                b.addEventListener('click', () => fechar(valor));
                caixa.appendChild(b);
            });
            fundo.appendChild(caixa);
            document.body.appendChild(fundo);
        });
    }
    db.collection('configuracoes').doc('pagamentos').onSnapshot(snap => {
        const d = snap.exists ? snap.data() : null;
        provedorPagamentoCartao = d?.provedorCartao || "mercadopago";
        maquininhaAtiva = d?.maquininhaAtiva !== false;
        pointTipoCartao = d?.pointTipoCartao || "credito";
        pointApi = d?.pointApi || "legacy";
        atualizarTipoCartaoVisivel();
    }, err => console.warn('Erro ao ler provedor de pagamento:', err.message));

    // Só usa o nome digitado se a caixinha "Identificar cliente" estiver
    // marcada — desmarcar esconde o campo, mas se não checasse isso aqui
    // um nome digitado antes e depois desmarcado ainda vazaria pra nota
    // fiscal (o campo só fica invisível, o texto continua no input).
    function nomeClienteAtual() {
        const identificar = $('chk-identificar-cliente').checked;
        const nome = identificar ? $('cliente-nome').value.trim() : '';
        return nome || "Balcão";
    }

    function cpfValido(cpf) {
        if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
        const dv = (n) => {
            let soma = 0;
            for (let i = 0; i < n; i++) soma += Number(cpf[i]) * (n + 1 - i);
            const r = (soma * 10) % 11;
            return r === 10 ? 0 : r;
        };
        return dv(9) === Number(cpf[9]) && dv(10) === Number(cpf[10]);
    }

    function cnpjValido(cnpj) {
        if (!/^\d{14}$/.test(cnpj) || /^(\d)\1{13}$/.test(cnpj)) return false;
        const dv = (base) => {
            const pesos = base.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
            const r = base.split('').reduce((s, d, i) => s + Number(d) * pesos[i], 0) % 11;
            return r < 2 ? 0 : 11 - r;
        };
        const d1 = dv(cnpj.slice(0, 12));
        return d1 === Number(cnpj[12]) && dv(cnpj.slice(0, 12) + d1) === Number(cnpj[13]);
    }

    // CPF/CNPJ na nota: sem documento a SEFAZ não aceita destinatário, então
    // só o nome nunca saía na NFC-e. Mesma regra do nome: só vale com a
    // caixinha marcada. CNPJ vai em campo próprio (cnpj_cliente) pra não ser
    // mandado como CPF por quem só conhece cpf_cliente.
    function docClienteAtual() {
        if (!$('chk-identificar-cliente').checked) return '';
        return $('cliente-cpf').value.replace(/\D/g, '');
    }

    function docsClienteAtual() {
        const doc = docClienteAtual();
        return {
            cpf_cliente: doc.length === 11 ? doc : null,
            cnpj_cliente: doc.length === 14 ? doc : null,
        };
    }

    // Documento inválido derruba a NFC-e na SEFAZ — barra antes de gravar a
    // venda (e antes de acionar a maquininha).
    function cpfInvalidoBloqueia() {
        const doc = docClienteAtual();
        if (doc && !cpfValido(doc) && !cnpjValido(doc)) {
            alert('CPF/CNPJ inválido. Corrija ou apague o documento para finalizar a venda.');
            $('cliente-cpf').focus();
            return true;
        }
        return false;
    }

    function limparCampoCliente() {
        $('cliente-nome').value = "";
        $('cliente-cpf').value = "";
        $('chk-identificar-cliente').checked = false;
        $('campo-cliente').classList.add('hidden');
    }

    async function finalizarVenda() {
        if (!sessaoAtual || !carrinho.length) return;
        if (cpfInvalidoBloqueia()) return;
        // Com a maquininha desativada, o Cartão segue o mesmo caminho manual de
        // Dinheiro/PIX abaixo: forma_pagamento continua "Cartão" (conta certo nos
        // relatórios), só não tenta acionar nenhum terminal físico.
        // Maquininha ativa: PIX (tipo qr, só na Orders API) e Cartão vão para a máquina; desativada, tudo manual.
        if (formaPagamento === "PIX" && maquininhaAtiva && !manualSemMaquina() && provedorPagamentoCartao !== "stone" && pointApi === "orders") {
            return finalizarVendaCartaoMaquininha(CRIAR_COBRANCA_POINT_URL, "Point");
        }
        if (formaPagamento === "Cartão" && maquininhaAtiva && !manualSemMaquina()) {
            return provedorPagamentoCartao === "stone" ? finalizarVendaCartaoMaquininha(CRIAR_COBRANCA_STONE_URL, "Stone") : finalizarVendaCartaoMaquininha(CRIAR_COBRANCA_POINT_URL, "Point");
        }

        const btn = $('btn-finalizar');
        btn.disabled = true;

        const total = totalCarrinho();
        const enviarCozinha = $('chk-cozinha').checked;
        const chave = CHAVE_PAG[formaPagamento] || "Dinheiro";

        const pedidoRef = db.collection(COL_PEDIDOS).doc();
        const movRef = db.collection(COL_MOVS).doc();
        const sessaoRef = db.collection(COL_SESSOES).doc(sessaoAtual.id);

        const pedido = {
            origem: "BALCAO",
            nome_cliente: nomeClienteAtual(),
            ...docsClienteAtual(),
            itens: carrinho.map(c => ({ id: c.id, nome_exibicao: c.nome, nome: c.nome, preco: c.preco, quantidade: c.qtd })),
            valor_total: total,
            forma_pagamento: formaPagamento,
            status: enviarCozinha ? "PENDENTE_PREPARO" : "CONCLUIDO",
            hora_pedido: FieldValue.serverTimestamp(),
            caixa_sessao_id: sessaoAtual.id
        };

        const movimento = {
            sessao_id: sessaoAtual.id,
            tipo: "VENDA",
            valor: total,
            forma_pagamento: formaPagamento,
            descricao: `Venda balcão (${carrinho.reduce((s, c) => s + c.qtd, 0)} itens)`,
            pedido_id: pedidoRef.id,
            operador: usuarioEmail,
            hora: FieldValue.serverTimestamp()
        };

        const updateSessao = {
            total_vendas: FieldValue.increment(total),
            qtd_vendas: FieldValue.increment(1),
            ["totais." + chave]: FieldValue.increment(total)
        };

        const batch = db.batch();
        batch.set(pedidoRef, pedido);
        batch.set(movRef, movimento);
        batch.update(sessaoRef, updateSessao);

        // Não faz "await" no commit: com persistência offline habilitada, a
        // Promise só resolve quando o servidor confirma (offline ela fica
        // pendurada). O pedido já foi gravado no cache local do Firestore
        // (por ID fixo, sem risco de duplicar) — a UI segue na hora e o
        // erro definitivo do servidor (se houver) chega depois, em segundo plano.
        batch.commit().catch(err => {
            flash(`⚠️ Falha ao sincronizar a venda de ${money(total)}: ${err.message}`);
        });

        // Venda de balcão sem cozinha já sai CONCLUIDA -> baixa o estoque
        if (!enviarCozinha && window.GestorChefEstoque) {
            window.GestorChefEstoque.baixarDoPedido(db, pedidoRef.id).then(avisarPratosDesativados).catch(() => {});
        }

        carrinho = [];
        limparCampoCliente();
        $('chk-cozinha').checked = false;
        atualizarTipoCartaoVisivel();
        renderCarrinho();
        atualizarBotaoFinalizar();
        flash(`✅ Venda registrada • ${money(total)} (${formaPagamento})`);

        // Emissão automática de NFC-e (se configurado) — só para venda concluída
        if (!enviarCozinha) {
            autoEmitirNFCe(pedidoRef.id, pedido);
        }
    }

    // Faixa fixa com "Cancelar cobrança" enquanto a Point espera o cartão — sem ela,
    // se o cliente desiste a cobrança fica pendurada na máquina. Devolve a função que remove a faixa.
    function mostrarAvisoCartaoPendente(pedidoId, total, rotulo) {
        let wrap = document.getElementById('cartao-pendentes');
        if (!wrap) {
            wrap = document.createElement('div');
            wrap.id = 'cartao-pendentes';
            wrap.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:16px;z-index:9999;display:flex;flex-direction:column;gap:8px;';
            document.body.appendChild(wrap);
        }
        const item = document.createElement('div');
        item.style.cssText = 'background:#2c3e50;color:#fff;padding:10px 14px;border-radius:10px;display:flex;align-items:center;gap:12px;box-shadow:0 4px 14px rgba(0,0,0,.3);';
        const txt = document.createElement('span');
        txt.textContent = `${rotulo === 'PIX' ? '📱 Aguardando PIX' : '💳 Aguardando cartão'} na maquininha • ${money(total)}`;
        const btn = document.createElement('button');
        btn.textContent = 'Cancelar cobrança';
        btn.style.cssText = 'background:#e74c3c;color:#fff;border:none;border-radius:8px;padding:6px 12px;font-weight:700;cursor:pointer;';
        btn.addEventListener('click', async () => {
            if (!confirm('Cancelar a cobrança na maquininha?')) return;
            btn.disabled = true;
            try {
                const user = firebase.auth().currentUser;
                if (!user) throw new Error('Sessão expirada. Entre novamente no sistema.');
                const resp = await fetch(CANCELAR_COBRANCA_POINT_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` },
                    body: JSON.stringify({ pedidoId })
                });
                const data = await resp.json().catch(() => ({}));
                if (!resp.ok) throw new Error(data.message || `erro ${resp.status}`);
                if (data.cancelado === false) flash('A cobrança já havia sido finalizada.');
                if (data.pendente) flash('Cancelamento solicitado à máquina. Aguarde a confirmação dela.');
            } catch (err) {
                alert('Não consegui cancelar a cobrança: ' + err.message);
                btn.disabled = false;
            }
        });
        item.append(txt, btn);
        wrap.appendChild(item);

        // A Smart 2 só recebe a cobrança sozinha quando está na tela de espera do PDV ("inicie a
        // opção pela frente do caixa"). Se a order seguir em "created", avisa o operador.
        const textoBase = txt.textContent;
        let tentativas = 0;
        const sonda = setInterval(async () => {
            tentativas++;
            if (tentativas > 80) { clearInterval(sonda); return; } // ~5 min (validade da ordem)
            try {
                const user = firebase.auth().currentUser;
                if (!user) return;
                const resp = await fetch(STATUS_COBRANCA_POINT_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` },
                    body: JSON.stringify({ pedidoId })
                });
                const d = await resp.json().catch(() => ({}));
                if (!resp.ok || !d.status) return;
                if (d.status === 'created') {
                    if (tentativas >= 2) txt.textContent = `${textoBase} — ⚠️ ainda não chegou: toque em "Inserir valor" na máquina`;
                } else {
                    txt.textContent = textoBase;
                    // Terminou (paga/cancelada/expirada): o servidor já fechou o pedido, o aviso some pelo snapshot.
                    if (['processed', 'canceled', 'expired', 'failed'].includes(d.status)) clearInterval(sonda);
                }
            } catch (_) { /* silencioso: é só um aviso */ }
        }, 4000);
        return () => { clearInterval(sonda); item.remove(); if (!wrap.children.length) wrap.remove(); };
    }

    // Venda no Cartão via maquininha física (Point/Mercado Pago ou Stone): dispara a
    // cobrança no terminal e só grava a venda como concluída quando o pagamento é
    // confirmado (webhook do backend atualiza o pedido). Não trava a tela esperando —
    // o caixa pode ver o status "Aguardando pagamento..." e o resultado chega sozinho.
    async function finalizarVendaCartaoMaquininha(criarCobrancaUrl, nomeProvedor) {
        let tipoCartao = null;
        if (nomeProvedor === 'Point' && tipoCartaoNoCaixa()) {
            tipoCartao = $('tipo-cartao').value; // Orders: já vai pronto, a máquina não pergunta
        } else if (nomeProvedor === 'Point' && pointTipoCartao === 'escolher' && pointApi !== 'orders') {
            tipoCartao = await escolherTipoCartao();
            if (!tipoCartao) return; // operador desistiu — nada foi enviado à máquina
        }
        const btn = $('btn-finalizar');
        btn.disabled = true;
        btn.textContent = 'Aguardando pagamento na maquininha...';

        const total = totalCarrinho();
        const enviarCozinha = $('chk-cozinha').checked;
        const pedidoRef = db.collection(COL_PEDIDOS).doc();

        let resp, data;
        try {
            const headers = { 'Content-Type': 'application/json' };
            if (nomeProvedor === 'Stone') {
                const user = firebase.auth().currentUser;
                if (!user) throw new Error('Sessao expirada. Entre novamente no sistema.');
                headers.Authorization = `Bearer ${await user.getIdToken()}`;
            }
            resp = await fetch(criarCobrancaUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    amount: total,
                    externalReference: pedidoRef.id,
                    terminal: 'caixa',
                    tipoCartao,
                    metodo: formaPagamento === "PIX" ? "qr" : undefined,
                    description: `Pedido balcão ${pedidoRef.id.slice(0, 6)}`
                })
            });
            data = await resp.json().catch(() => ({}));
        } catch (err) {
            alert('Falha ao contatar a maquininha: ' + err.message);
            atualizarBotaoFinalizar();
            return;
        }
        if (!resp.ok) {
            alert('Maquininha recusou a cobrança: ' + (data.message || `erro ${resp.status}`));
            atualizarBotaoFinalizar();
            return;
        }

        const paymentIntentId = data.id;
        if (!paymentIntentId) {
            alert('Resposta inesperada da maquininha (sem id da cobrança).');
            atualizarBotaoFinalizar();
            return;
        }

        const pedido = {
            origem: "BALCAO",
            nome_cliente: nomeClienteAtual(),
            ...docsClienteAtual(),
            itens: carrinho.map(c => ({ id: c.id, nome_exibicao: c.nome, nome: c.nome, preco: c.preco, quantidade: c.qtd })),
            valor_total: total,
            forma_pagamento: formaPagamento,
            status: "AGUARDANDO_CARTAO",
            status_pos_pagamento: enviarCozinha ? "PENDENTE_PREPARO" : "CONCLUIDO",
            pagamento_id: paymentIntentId,
            operador: usuarioEmail,
            hora_pedido: FieldValue.serverTimestamp(),
            caixa_sessao_id: sessaoAtual.id
        };

        try {
            await pedidoRef.set(pedido);
        } catch (err) {
            alert("Erro ao registrar a venda: " + err.message);
            atualizarBotaoFinalizar();
            return;
        }

        // Limpa o carrinho na hora — a venda já foi disparada na maquininha, o
        // caixa pode atender o próximo cliente enquanto espera a confirmação.
        carrinho = [];
        limparCampoCliente();
        $('chk-cozinha').checked = false;
        renderCarrinho();
        flash(`💳 Aguardando confirmação da maquininha (${nomeProvedor}) • ${money(total)}`);
        atualizarBotaoFinalizar();

        // Observa o pedido até a confirmação (ou cancelamento) chegar pelo webhook,
        // para então dar baixa no estoque e emitir a NFC-e — só uma vez.
        const removerAviso = nomeProvedor === 'Point' ? mostrarAvisoCartaoPendente(pedidoRef.id, total, formaPagamento) : () => {};
        const unsub = pedidoRef.onSnapshot(snap => {
            const d = snap.data();
            if (!d || d.status === 'AGUARDANDO_CARTAO') return;
            unsub();
            removerAviso();
            if (d.status === 'CANCELADO_PAGAMENTO') {
                flash(`❌ Pagamento ${formaPagamento === 'PIX' ? 'por PIX' : 'no cartão'} não aprovado (pedido ${pedidoRef.id.slice(0, 6)})`);
                return;
            }
            flash(`✅ ${formaPagamento === 'PIX' ? 'PIX aprovado' : 'Cartão aprovado'} • ${money(d.valor_total)}`);
            if (window.GestorChefEstoque) {
                window.GestorChefEstoque.baixarDoPedido(db, pedidoRef.id).then(avisarPratosDesativados).catch(() => {});
            }
            if (d.status === 'CONCLUIDO') autoEmitirNFCe(pedidoRef.id, d);
        }, err => console.error('Erro ao observar pagamento no cartão:', err));
    }

    // ============================================================
    //  CONTA DIVIDIDA (rateio entre vários clientes)
    //  O pedido nasce no 1º pagamento como conta em aberto (AGUARDANDO_PAGAMENTO, que nenhuma tela
    //  de faturamento conta como venda) e só vira venda — com baixa de estoque e NFC-e — quando a
    //  última parte quita o total. Cada parte é gravada junto com o movimento do caixa, num lote só.
    // ============================================================
    const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
    function lerValor(el) {
        const n = parseFloat(String(el.value).replace(',', '.'));
        return isFinite(n) ? r2(n) : 0;
    }
    function rotuloPedido(p) {
        if (p.origem === 'MESA') return `Mesa ${p.mesa_numero || '-'}`;
        return `Balcão • ${p.nome_cliente || 'Balcão'}`;
    }

    // Números da conta que está no painel: carrinho novo, ou pedido em aberto carregado.
    function valoresConta() {
        // conta_dividida:true evita que uma mesa/totem ainda sem pagamento "ganhe" um pagamento do valor_total.
        const pagamentos = contaAtiva ? PagamentosPedido.doPedido({ ...contaAtiva, conta_dividida: true }) : [];
        const travada = pagamentos.length > 0; // com pagamento recebido, total e taxa não mudam mais
        const subtotal = contaAtiva
            ? r2(Number(contaAtiva.subtotal_itens != null ? contaAtiva.subtotal_itens : contaAtiva.valor_total) || 0)
            : r2(totalCarrinho());
        const pct = travada
            ? Number(contaAtiva.taxa_servico_pct) || 0
            : Math.min(30, Math.max(0, parseFloat(String($('split-taxa').value).replace(',', '.')) || 0));
        const taxa = travada ? r2(Number(contaAtiva.taxa_servico) || 0) : r2(subtotal * pct / 100);
        const total = travada ? r2(Number(contaAtiva.valor_total) || 0) : r2(subtotal + taxa);
        const pago = r2(pagamentos.reduce((s, x) => s + x.valor, 0));
        return { pagamentos, travada, subtotal, pct, taxa, total, pago, falta: r2(Math.max(0, total - pago)) };
    }

    const FORMAS_SPLIT = ['Dinheiro', 'PIX', 'Cartão'];

    function novaLinha() { return { valor: '', forma: 'Dinheiro', recebido: '', troco: false }; }

    // Quantas pessoas ainda vão pagar = total de pessoas - quem já pagou (sempre ao menos uma enquanto falta valor).
    function ajustarLinhas() {
        const v = valoresConta();
        const pendentes = v.falta > 0 ? Math.max(1, pessoas - v.pagamentos.length) : 0;
        while (linhas.length < pendentes) linhas.push(novaLinha());
        if (linhas.length > pendentes) linhas.length = pendentes;
        return v;
    }

    // Divide o que falta igualmente entre as pessoas pendentes; os centavos que sobram vão para a última.
    function distribuirIgual() {
        const v = ajustarLinhas();
        const n = linhas.length;
        if (!n) return;
        const parte = Math.floor((v.falta / n) * 100) / 100;
        linhas.forEach((l, i) => { l.valor = String(i === n - 1 ? r2(v.falta - parte * (n - 1)) : parte).replace('.', ','); });
    }

    function mudarPessoas(delta) {
        const v = valoresConta();
        pessoas = Math.min(20, Math.max(v.pagamentos.length + 1, pessoas + delta));
        distribuirIgual();
        renderSplit();
    }

    function valorLinha(l) { return lerValor({ value: l.valor }); }

    // Resumo e botões "Receber" — sem recriar os campos (não rouba o foco de quem está digitando).
    function atualizarResumoSplit() {
        const v = valoresConta();
        $('split-total').textContent = money(v.total);
        $('split-pago').textContent = money(v.pago);
        $('split-falta').textContent = money(v.falta);
        $('cart-total').textContent = money(v.total);
        const wrap = $('split-linhas');
        wrap.querySelectorAll('.split-pessoa[data-i]').forEach(el => {
            const l = linhas[Number(el.dataset.i)];
            if (!l) return;
            const valor = valorLinha(l);
            const btn = el.querySelector('.sp-receber');
            btn.disabled = !(sessaoAtual && v.falta > 0 && valor > 0 && valor <= v.falta + 0.004);
            btn.textContent = !sessaoAtual ? 'Abra o caixa para vender' : `Receber ${money(valor)}`;
            const t = el.querySelector('.sp-troco');
            if (t) { const rec = lerValor({ value: l.recebido }); t.textContent = rec > valor && valor > 0 ? `Troco ${money(r2(rec - valor))}` : ''; }
        });
        const soma = r2(linhas.reduce((t, l) => t + valorLinha(l), 0));
        const av = $('split-aviso');
        if (av) av.textContent = v.falta > 0 && Math.abs(soma - v.falta) > 0.004 ? `As partes somam ${money(soma)}, mas faltam ${money(v.falta)}.` : '';
    }

    // Monta as linhas: quem já pagou (travado) e uma linha por pessoa que ainda vai pagar.
    function renderSplit() {
        if (!dividir) return;
        const v = ajustarLinhas();
        $('split-taxa').disabled = v.travada;
        if (v.travada) $('split-taxa').value = v.pct;
        $('split-pessoas').textContent = String(Math.max(pessoas, v.pagamentos.length + linhas.length));
        const wrap = $('split-linhas');
        const pagas = v.pagamentos.map((p, i) =>
            `<div class="split-pessoa paga"><span>✔ Pessoa ${i + 1} • ${escapeHtml(p.forma)}</span><span>${money(p.valor)}</span></div>`).join('');
        const pendentes = linhas.map((l, i) => `
            <div class="split-pessoa" data-i="${i}">
                <div class="sp-top"><span>Pessoa ${v.pagamentos.length + i + 1}</span>
                    <input class="sp-valor" inputmode="decimal" placeholder="R$ 0,00" value="${escapeHtml(l.valor)}" aria-label="Valor da pessoa ${v.pagamentos.length + i + 1}"></div>
                <div class="sp-formas">${FORMAS_SPLIT.map(f => `<button type="button" data-f="${f}" class="${l.forma === f ? 'active' : ''}">${f}</button>`).join('')}</div>
                ${/dinheiro/i.test(l.forma) ? (l.troco
                    ? `<div class="sp-troco-linha"><input class="sp-rec" inputmode="decimal" placeholder="Cliente entregou (R$)" value="${escapeHtml(l.recebido)}"><span class="sp-troco"></span></div>`
                    : '<button type="button" class="sp-troco-btn">💵 Calcular troco</button>') : ''}
                <button type="button" class="sp-receber">Receber</button>
            </div>`).join('');
        wrap.innerHTML = pagas + pendentes + '<div class="split-aviso" id="split-aviso"></div>';
        wrap.querySelectorAll('.split-pessoa[data-i]').forEach(el => {
            const i = Number(el.dataset.i);
            el.querySelector('.sp-valor').addEventListener('input', e => { linhas[i].valor = e.target.value; atualizarResumoSplit(); });
            el.querySelectorAll('.sp-formas button').forEach(b => b.addEventListener('click', () => {
                linhas[i].forma = b.dataset.f; if (!/dinheiro/i.test(b.dataset.f)) { linhas[i].troco = false; linhas[i].recebido = ''; }
                renderSplit();
            }));
            const tb = el.querySelector('.sp-troco-btn');
            if (tb) tb.addEventListener('click', () => { linhas[i].troco = true; renderSplit(); const r = $('split-linhas').querySelector(`.split-pessoa[data-i="${i}"] .sp-rec`); if (r) r.focus(); });
            const rec = el.querySelector('.sp-rec');
            if (rec) rec.addEventListener('input', e => { linhas[i].recebido = e.target.value; atualizarResumoSplit(); });
            el.querySelector('.sp-receber').addEventListener('click', () => registrarParte(i));
        });
        atualizarResumoSplit();
    }

    function atualizarSplit() {
        $('split-wrap').classList.toggle('hidden', !dividir);
        $('btn-finalizar').classList.toggle('hidden', dividir);
        $('pag-grid').classList.toggle('hidden', dividir); // na divisão a forma é escolhida em cada pessoa
        atualizarTipoCartaoVisivel();
        if (!dividir) return;
        // Carrinho/taxa mudaram: refaz a divisão igual (só enquanto ninguém pagou).
        if (!valoresConta().travada || !linhas.length) distribuirIgual();
        renderSplit();
        $('btn-split-sair').classList.toggle('hidden', !contaAtiva);
        $('chk-dividir').disabled = !!contaAtiva;
        $('chk-cozinha').disabled = !!contaAtiva;
        $('chk-identificar-cliente').disabled = !!contaAtiva;
    }

    function limparPainelConta() {
        contaAtiva = null;
        dividir = false;
        pessoas = 2;
        linhas = [];
        carrinho = [];
        $('chk-dividir').checked = false;
        $('split-taxa').value = '0';
        limparCampoCliente();
        $('chk-cozinha').checked = false;
        $('chk-dividir').disabled = false;
        $('chk-cozinha').disabled = false;
        $('chk-identificar-cliente').disabled = false;
        renderCarrinho();
    }

    // Carrega uma conta já aberta (balcão, mesa ou totem) no painel para receber a próxima parte.
    function carregarConta(id) {
        const p = comandasPendentes.find(x => x.id === id);
        if (!p) return;
        if (!contaAtiva && carrinho.length && !confirm('O carrinho atual será descartado para abrir esta conta. Continuar?')) return;
        contaAtiva = { ...p };
        carrinho = (p.itens || []).map(i => ({
            id: i.id || '',
            nome: i.nome_exibicao || i.nome || 'Item',
            preco: i.preco_unitario != null ? Number(i.preco_unitario) : (Number(i.preco) || 0),
            qtd: Number(i.quantidade || i.qtd) || 1
        }));
        dividir = true;
        $('chk-dividir').checked = true;
        $('chk-cozinha').checked = p.status_pos_pagamento === 'PENDENTE_PREPARO';
        pessoas = Math.max(Number(p.pessoas_total) || 0, PagamentosPedido.doPedido({ ...p, conta_dividida: true }).length + 1);
        linhas = [];
        const modal = $('comandas-modal');
        if (modal) modal.classList.add('hidden');
        renderCarrinho();
    }

    async function registrarParte(idx) {
        if (!sessaoAtual || !dividir) return;
        if (!contaAtiva && cpfInvalidoBloqueia()) return;
        const linha = linhas[idx];
        if (!linha) return;
        const forma = linha.forma;
        const v = valoresConta();
        let valor = valorLinha(linha);
        if (valor <= 0 || valor > v.falta + 0.004) { alert(`Informe um valor entre R$ 0,01 e ${money(v.falta)}.`); return; }
        if (valor > v.falta) valor = v.falta;
        let recebido = null;
        if (/dinheiro/i.test(forma)) {
            const rec = lerValor({ value: linha.recebido });
            if (rec > 0) {
                if (rec < valor) { alert('O dinheiro recebido é menor que o valor desta parte.'); return; }
                recebido = rec;
            }
        }
        const chave = CHAVE_PAG[forma] || 'Dinheiro';
        const pagamento = { forma: forma, valor, recebido, hora: firebase.firestore.Timestamp.now(), sessao_id: sessaoAtual.id, operador: usuarioEmail };
        const quita = r2(v.falta - valor) <= 0.004;
        const novoPago = r2(v.pago + valor);

        const pedidoRef = contaAtiva ? db.collection(COL_PEDIDOS).doc(contaAtiva.id) : db.collection(COL_PEDIDOS).doc();
        const origem = contaAtiva ? contaAtiva.origem : 'BALCAO';
        const posPagamento = contaAtiva ? (contaAtiva.status_pos_pagamento || 'CONCLUIDO') : ($('chk-cozinha').checked ? 'PENDENTE_PREPARO' : 'CONCLUIDO');
        // Mesa: pagar = concluir. Balcão: como foi marcado.
        const statusFinal = origem === 'MESA' ? 'CONCLUIDO' : posPagamento;
        const rotulo = contaAtiva ? rotuloPedido(contaAtiva) : 'Balcão';

        const batch = db.batch();
        let pedidoLocal;
        if (!contaAtiva) {
            pedidoLocal = {
                origem: 'BALCAO',
                nome_cliente: nomeClienteAtual(),
                ...docsClienteAtual(),
                itens: carrinho.map(c => ({ id: c.id, nome_exibicao: c.nome, nome: c.nome, preco: c.preco, quantidade: c.qtd })),
                subtotal_itens: v.subtotal, taxa_servico: v.taxa, taxa_servico_pct: v.pct, valor_total: v.total, pessoas_total: pessoas,
                forma_pagamento: 'Dividido', conta_dividida: true, conta_aberta: !quita,
                status: quita ? statusFinal : 'AGUARDANDO_PAGAMENTO',
                status_pos_pagamento: posPagamento,
                pagamentos: [pagamento], valor_pago: novoPago,
                caixa_sessao_id: sessaoAtual.id, operador: usuarioEmail
            };
            batch.set(pedidoRef, { ...pedidoLocal, hora_pedido: FieldValue.serverTimestamp(), ...(quita ? { pago_em: FieldValue.serverTimestamp() } : {}) });
        } else {
            const upd = { pagamentos: FieldValue.arrayUnion(pagamento), valor_pago: novoPago, conta_aberta: !quita };
            if (!v.travada) Object.assign(upd, { subtotal_itens: v.subtotal, taxa_servico: v.taxa, taxa_servico_pct: v.pct, valor_total: v.total, forma_pagamento: 'Dividido', conta_dividida: true });
            if (quita) Object.assign(upd, { status: statusFinal, caixa_sessao_id: sessaoAtual.id, pago_em: FieldValue.serverTimestamp() });
            batch.update(pedidoRef, upd);
            pedidoLocal = { ...contaAtiva, subtotal_itens: v.subtotal, taxa_servico: v.taxa, taxa_servico_pct: v.pct, valor_total: v.total, pessoas_total: pessoas,
                forma_pagamento: 'Dividido', conta_dividida: true, conta_aberta: !quita, status: quita ? statusFinal : contaAtiva.status,
                pagamentos: [...(Array.isArray(contaAtiva.pagamentos) ? contaAtiva.pagamentos : []), pagamento], valor_pago: novoPago };
        }
        batch.set(db.collection(COL_MOVS).doc(), {
            sessao_id: sessaoAtual.id, tipo: 'VENDA', valor, forma_pagamento: forma,
            descricao: `Conta dividida ${rotulo.toLowerCase()} (${quita ? 'última parte' : 'parte'})`,
            pedido_id: pedidoRef.id, operador: usuarioEmail, hora: FieldValue.serverTimestamp()
        });
        batch.update(db.collection(COL_SESSOES).doc(sessaoAtual.id), {
            total_vendas: FieldValue.increment(valor),
            ...(quita ? { qtd_vendas: FieldValue.increment(1) } : {}),
            ['totais.' + chave]: FieldValue.increment(valor)
        });
        if (quita && contaAtiva) {
            if (contaAtiva.comanda_id) {
                batch.update(db.collection(COL_COMANDAS).doc(contaAtiva.comanda_id), {
                    status: 'FECHADA', forma_pagamento: 'Dividido', caixa_sessao_id: sessaoAtual.id, fechada_em: FieldValue.serverTimestamp()
                });
            }
            if (contaAtiva.mesa_id) {
                batch.update(db.collection(COL_MESAS).doc(contaAtiva.mesa_id), { status: 'LIVRE', comanda_id: null, pedido_id: null, total_atual: 0 });
            }
        }
        // Sem await no commit (persistência offline): vale o mesmo cuidado das outras vendas.
        batch.commit().catch(err => flash(`⚠️ Falha ao sincronizar o pagamento de ${money(valor)}: ${err.message}`));

        linhas.splice(idx, 1); // essa pessoa já pagou
        if (!quita) {
            contaAtiva = { id: pedidoRef.id, ...pedidoLocal };
            flash(`✅ ${money(valor)} (${forma}) recebido • falta ${money(r2(v.falta - valor))}`);
            pessoas = Math.max(pessoas, v.pagamentos.length + 1 + linhas.length);
            renderCarrinho();
            return;
        }
        flash(`✅ Conta quitada • ${money(v.total)} em ${v.pagamentos.length + 1} pagamento(s)`);
        // Baixa o estoque no mesmo momento em que as vendas à vista já faziam.
        if (window.GestorChefEstoque && (origem !== 'BALCAO' || statusFinal === 'CONCLUIDO')) {
            window.GestorChefEstoque.baixarDoPedido(db, pedidoRef.id).then(avisarPratosDesativados).catch(() => {});
        }
        if (origem !== 'BALCAO' || statusFinal === 'CONCLUIDO') {
            autoEmitirNFCe(pedidoRef.id, { ...pedidoLocal, status: statusFinal, conta_aberta: false });
        }
        limparPainelConta();
    }

    // ============================================================
    //  OPERAÇÃO DE CAIXA
    // ============================================================
    function configurarCaixa() {
        $('btn-abrir-caixa').addEventListener('click', abrirCaixa);
        $('btn-fechar-caixa').addEventListener('click', fecharCaixa);
        $('btn-sangria').addEventListener('click', () => movimentoManual('SANGRIA'));
        $('btn-suprimento').addEventListener('click', () => movimentoManual('SUPRIMENTO'));
    }

    function ouvirSessaoAberta() {
        db.collection(COL_SESSOES)
            .where("status", "==", "ABERTO")
            .limit(1)
            .onSnapshot(snap => {
                if (snap.empty) {
                    sessaoAtual = null;
                } else {
                    const doc = snap.docs[0];
                    sessaoAtual = { id: doc.id, ...doc.data() };
                }
                renderEstadoCaixa();
                atualizarBotaoFinalizar();
                renderComandasPendentes();
                ouvirMovimentos();
            }, err => console.error("Erro sessão:", err));
    }

    function renderEstadoCaixa() {
        const ind = $('caixa-indicador');
        if (sessaoAtual) {
            ind.textContent = "Caixa: ABERTO";
            ind.className = "aberto";
            $('caixa-fechado-area').classList.add('hidden');
            $('caixa-aberto-area').classList.remove('hidden');
            const ab = sessaoAtual.aberto_em && sessaoAtual.aberto_em.toDate
                ? sessaoAtual.aberto_em.toDate().toLocaleString('pt-BR') : '--';
            $('info-abertura').textContent = ab;
            $('info-fundo').textContent = money(sessaoAtual.fundo_troco);
            renderResumo();
        } else {
            ind.textContent = "Caixa: FECHADO";
            ind.className = "fechado";
            $('caixa-fechado-area').classList.remove('hidden');
            $('caixa-aberto-area').classList.add('hidden');
            $('resumo-conteudo').innerHTML = '<p style="color:#7f8c8d;font-size:.9rem;">Abra o caixa para ver o resumo.</p>';
        }
    }

    function saldoDinheiroEsperado(s) {
        const dinheiro = (s.totais && s.totais.Dinheiro) || 0;
        return (s.fundo_troco || 0) + dinheiro + (s.suprimentos_total || 0) - (s.sangrias_total || 0);
    }

    function renderResumo() {
        const s = sessaoAtual;
        const t = s.totais || {};
        $('resumo-conteudo').innerHTML = `
            <div class="linha"><span>💵 Dinheiro</span><span>${money(t.Dinheiro)}</span></div>
            <div class="linha"><span>📱 PIX</span><span>${money(t.PIX)}</span></div>
            <div class="linha"><span>💳 Cartão</span><span>${money(t.Cartao)}</span></div>
            <div class="linha"><span>Suprimentos</span><span>${money(s.suprimentos_total)}</span></div>
            <div class="linha"><span>Sangrias</span><span>- ${money(s.sangrias_total)}</span></div>
            <div class="linha"><span>Qtd. vendas</span><span>${s.qtd_vendas || 0}</span></div>
            <div class="linha total"><span>Total vendido</span><span>${money(s.total_vendas)}</span></div>
            <div class="linha"><span>Saldo esperado em dinheiro</span><strong>${money(saldoDinheiroEsperado(s))}</strong></div>
        `;
    }

    // Sem "await" no commit em nenhuma das operações abaixo: com persistência
    // offline habilitada, a Promise de commit só resolve quando o servidor
    // confirma (offline ela fica pendurada — o caixa pareceria travado). Como
    // a função inteira roda de forma síncrona até o fim (sem pontos de
    // suspensão), um segundo clique não consegue começar antes do primeiro
    // terminar — isso já evita abrir/fechar caixa ou lançar o mesmo
    // movimento em duplicidade.
    function abrirCaixa() {
        if (sessaoAtual) return;
        const fundo = parseFloat($('fundo-troco').value) || 0;
        const ref = db.collection(COL_SESSOES).doc();
        const movRef = db.collection(COL_MOVS).doc();
        const batch = db.batch();
        batch.set(ref, {
            status: "ABERTO",
            operador: usuarioEmail,
            aberto_em: FieldValue.serverTimestamp(),
            fechado_em: null,
            fundo_troco: fundo,
            totais: { Dinheiro: 0, PIX: 0, Cartao: 0 },
            total_vendas: 0,
            qtd_vendas: 0,
            suprimentos_total: 0,
            sangrias_total: 0
        });
        batch.set(movRef, {
            sessao_id: ref.id, tipo: "ABERTURA", valor: fundo, forma_pagamento: "Dinheiro",
            descricao: "Abertura de caixa (fundo de troco)", operador: usuarioEmail,
            hora: FieldValue.serverTimestamp()
        });
        batch.commit().catch(err => flash("⚠️ Falha ao sincronizar abertura de caixa: " + err.message));
        flash("Caixa aberto.");
        trocarAba('pdv');
    }

    function movimentoManual(tipo) {
        if (!sessaoAtual) return;
        const label = tipo === 'SANGRIA' ? 'Sangria (retirada)' : 'Suprimento (entrada)';
        const valStr = prompt(`${label}\nValor em R$:`);
        if (valStr === null) return;
        const valor = parseFloat(valStr.replace(',', '.'));
        if (isNaN(valor) || valor <= 0) { alert("Valor inválido."); return; }
        const descricao = prompt("Descrição (opcional):") || label;

        const campo = tipo === 'SANGRIA' ? 'sangrias_total' : 'suprimentos_total';
        const batch = db.batch();
        batch.set(db.collection(COL_MOVS).doc(), {
            sessao_id: sessaoAtual.id, tipo, valor, forma_pagamento: "Dinheiro",
            descricao, operador: usuarioEmail, hora: FieldValue.serverTimestamp()
        });
        batch.update(db.collection(COL_SESSOES).doc(sessaoAtual.id), {
            [campo]: FieldValue.increment(valor)
        });
        batch.commit().catch(err => flash(`⚠️ Falha ao sincronizar ${label.toLowerCase()}: ${err.message}`));
        flash(`${label} de ${money(valor)} registrada.`);
    }

    async function fecharCaixa() {
        if (!sessaoAtual) return;
        const comParte = comandasPendentes.filter(p => p.conta_dividida && PagamentosPedido.doPedido(p).length);
        if (comParte.length) {
            const soma = comParte.reduce((t, p) => t + (Number(p.valor_total) - PagamentosPedido.saldo(p)), 0);
            if (!confirm(`Há ${comParte.length} conta(s) dividida(s) em aberto, com ${money(soma)} já recebidos neste caixa.\nElas continuam abertas para receber o restante depois. Fechar o caixa mesmo assim?`)) return;
        }
        const esperado = saldoDinheiroEsperado(sessaoAtual);
        const contadoStr = prompt(`Fechamento de caixa.\nSaldo esperado em dinheiro: ${money(esperado)}\n\nValor contado na gaveta (R$):`);
        if (contadoStr === null) return;
        const contado = parseFloat(contadoStr.replace(',', '.'));
        if (isNaN(contado)) { alert("Valor inválido."); return; }
        const diferenca = contado - esperado;
        const msgDif = diferenca === 0 ? "Sem diferença." :
            (diferenca > 0 ? `Sobra de ${money(diferenca)}` : `Falta de ${money(Math.abs(diferenca))}`);
        if (!confirm(`Confirmar fechamento?\n${msgDif}`)) return;

        const batch = db.batch();
        batch.update(db.collection(COL_SESSOES).doc(sessaoAtual.id), {
            status: "FECHADO",
            fechado_em: FieldValue.serverTimestamp(),
            conferencia: contado,
            saldo_esperado: esperado,
            diferenca: diferenca
        });
        batch.set(db.collection(COL_MOVS).doc(), {
            sessao_id: sessaoAtual.id, tipo: "FECHAMENTO", valor: contado, forma_pagamento: "Dinheiro",
            descricao: `Fechamento. Esperado ${money(esperado)} | Contado ${money(contado)} | ${msgDif}`,
            operador: usuarioEmail, hora: FieldValue.serverTimestamp()
        });
        batch.commit().catch(err => flash("⚠️ Falha ao sincronizar fechamento de caixa: " + err.message));
        flash("Caixa fechado. " + msgDif);
    }

    // ---------- Movimentos da sessão ----------
    function ouvirMovimentos() {
        if (unsubMovs) { unsubMovs(); unsubMovs = null; }
        const lista = $('lista-movimentos');
        if (!sessaoAtual) {
            lista.innerHTML = '<p style="color:#7f8c8d;">Sem movimentações.</p>';
            vendasPendentes = 0;
            atualizarIndicadorConexao();
            return;
        }
        unsubMovs = db.collection(COL_MOVS)
            .where("sessao_id", "==", sessaoAtual.id)
            .onSnapshot({ includeMetadataChanges: true }, snap => {
                vendasPendentes = snap.docs.filter(d => d.metadata.hasPendingWrites).length;
                atualizarIndicadorConexao();
                const movs = [];
                snap.forEach(d => movs.push(d.data()));
                movs.sort((a, b) => {
                    const ta = a.hora && a.hora.toDate ? a.hora.toDate().getTime() : 0;
                    const tb = b.hora && b.hora.toDate ? b.hora.toDate().getTime() : 0;
                    return tb - ta;
                });
                if (!movs.length) { lista.innerHTML = '<p style="color:#7f8c8d;">Sem movimentações.</p>'; return; }
                lista.innerHTML = movs.map(m => {
                    const h = m.hora && m.hora.toDate ? m.hora.toDate().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '--';
                    const sinal = (m.tipo === 'SANGRIA' || m.tipo === 'ESTORNO') ? '-' : '';
                    return `<div class="linha">
                        <span>${h} • <strong>${m.tipo}</strong> ${escapeHtml(m.descricao || '')}</span>
                        <span>${sinal}${money(m.valor)}</span>
                    </div>`;
                }).join('');
            }, err => console.error("Erro movimentos:", err));
    }

    // ---------- Emissão fiscal automática (respeita Configurações → Fiscal) ----------
    // FiscalClient.emitirAutomatico já marca o pedido como pendente quando falha
    // (ex.: sem internet no momento da venda) — o retry automático do
    // fiscal-client.js tenta de novo sozinho assim que a conexão voltar.
    async function autoEmitirNFCe(pedidoId, pedido) {
        if (!window.FiscalClient) return;
        try {
            const nota = await FiscalClient.emitirAutomatico(pedidoId, pedido);
            if (nota) flash(`🧾 NFC-e emitida (nº ${nota.nNF})`);
        } catch (err) {
            flash('⚠️ NFC-e automática não emitida — tentaremos de novo quando a conexão voltar.');
        }
    }

    // Avisa o operador quando a baixa de estoque desativou algum prato
    // automaticamente (insumo esgotou) — pra não passar batido.
    function avisarPratosDesativados(resultado) {
        const pratos = resultado && resultado.pratos_desativados;
        if (pratos && pratos.length) {
            flash(`⚠️ Estoque esgotado: ${pratos.join(', ')} ${pratos.length > 1 ? 'foram desativados' : 'foi desativado'} do cardápio.`);
        }
    }

    // ---------- Feedback rápido ----------
    function flash(msg) {
        const d = document.createElement('div');
        d.textContent = msg;
        d.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#2c3e50;color:#fff;padding:12px 20px;border-radius:10px;z-index:9999;box-shadow:0 4px 14px rgba(0,0,0,.3);font-size:.95rem;';
        document.body.appendChild(d);
        setTimeout(() => d.remove(), 2600);
    }
});
