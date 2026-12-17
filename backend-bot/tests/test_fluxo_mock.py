# -*- coding: utf-8 -*-
"""Teste de fluxo SEM rede: Firestore em memória (mock-firestore) e uma
OpenAI de mentira que segue um roteiro fixo de tool calls. Não testa a
inteligência do modelo — testa o encanamento: rota /chat_app → ferramentas
→ Firestore → asserções do harness. Serve pra pegar regressão de código
(um campo renomeado, uma exceção nova) sem gastar token nem subir emulador.

    pip install mock-firestore
    cd backend-bot
    python -m pytest tests/test_fluxo_mock.py -q
"""
import json
import os
import sys
import types
from unittest import mock

import pytest

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, RAIZ)
sys.path.insert(0, os.path.join(RAIZ, "tests"))

pytest.importorskip("mockfirestore")

from firestore_memoria import FirestoreMemoria, importar_app_sem_firebase  # noqa: E402
import harness_avaliar  # noqa: E402  (a função 'avaliar' isolada do harness)
import seed_emulador     # noqa: E402

bot = importar_app_sem_firebase(RAIZ)


# ---------- OpenAI de mentira: roteiro por última mensagem do cliente ----------
class _Msg:
    def __init__(self, content=None, tool_calls=None):
        self.content, self.tool_calls, self.role = content, tool_calls, "assistant"


def _tc(nome, args):
    return types.SimpleNamespace(id="call_1", function=types.SimpleNamespace(name=nome, arguments=json.dumps(args)))


class _Resp:
    def __init__(self, msg):
        self.choices = [types.SimpleNamespace(message=msg)]
        self.usage = types.SimpleNamespace(prompt_tokens=100, completion_tokens=20)


def _fake_openai_factory(roteiro):
    """roteiro: {ultima_msg_cliente: passos}, onde passos é
       - (tool, texto)            → 1 tool call, depois o texto (forma curta), ou
       - [tool1, tool2, ..., texto] → tool calls encadeadas numa mesma mensagem
         do cliente (cada rodada do loop consome um passo), fechando com texto.
    O passo é escolhido pelo número de resultados de ferramenta já presentes
    desde a última mensagem do cliente. tool_choice="none" sempre devolve texto."""
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        idx_user = max(i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "user")
        ultima = messages[idx_user]["content"]
        feitos = sum(1 for m in messages[idx_user:] if isinstance(m, dict) and m.get("role") == "tool")
        passos = roteiro.get(ultima, [f"[eco] {ultima}"])
        if isinstance(passos, tuple):
            passos = [passos[0], passos[1]] if passos[0] else [passos[1]]
        passo = passos[min(feitos, len(passos) - 1)]
        if isinstance(passo, tuple) and tools is not None and tool_choice != "none":
            return _Resp(_Msg(tool_calls=[_tc(*passo)]))
        texto = passo if isinstance(passo, str) else "[texto forçado]"
        return _Resp(_Msg(content=texto))
    return types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))


@pytest.fixture
def ambiente(monkeypatch):
    db = FirestoreMemoria()
    monkeypatch.setattr(bot, "db", db)
    seed_emulador.semear(db, limpar=False)
    bot.carregar_cardapio(forcar=True)
    return db


def _codigo(nome):
    """Código curto do item no cardápio em memória (como a IA leria no prompt)."""
    for it in bot.carregar_cardapio(forcar=True):
        if it.get("nome") == nome:
            return it["codigo"]
    raise KeyError(nome)


def _log_da_mensagem(db, mensagem):
    """Entrada de conversas_log de uma mensagem específica (a ordem do
    stream em memória não é garantida — não use [-1])."""
    return next(l.to_dict() for l in db.collection("conversas_log").stream()
                if l.to_dict().get("mensagem_cliente") == mensagem)


def _conversar(tel, msgs):
    c = bot.app.test_client()
    return [(c.post("/chat_app", json={"usuario_id": tel, "mensagem": m}).get_json() or {}).get("resposta") or "" for m in msgs]


def _pedidos(db, tel):
    return [d.to_dict() for d in db.collection("pedidos").where("telefone_cliente", "==", tel).stream()]


def test_fluxo_retirada_completo(ambiente, monkeypatch):
    """Caminho feliz com as ferramentas do rascunho: cada passo grava no
    servidor; fechar_pedido não recebe nada e cria 1 pedido com a conta certa."""
    pc = _codigo("pastel de carne")
    roteiro = {
        "quero 2 pastel de carne": (("adicionar_item", {"item_id": pc, "quantidade": 2}), "Anotei 2 pastéis de carne. Mais alguma coisa?"),
        "retirada": (("definir_entrega", {"tipo": "RETIRADA"}), "Retirada. Como vai pagar?"),
        "dinheiro": (("definir_pagamento", {"forma": "dinheiro"}), "Qual seu nome?"),
        "Murilo": [("definir_nome", {"nome": "Murilo"}), ("ver_resumo", {}), "2x Pastel de Carne, total R$ 16,00. Posso fechar?"],
        "sim": (("fechar_pedido", {}), "Pedido registrado! Total R$ 16,00."),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000001"
    respostas = _conversar(tel, ["oi", "quero 2 pastel de carne", "retirada", "dinheiro", "Murilo", "sim"])
    pedidos = _pedidos(ambiente, tel)
    assert harness_avaliar.avaliar({"pedidos": 1, "tipo_entrega": "RETIRADA", "valor_total": 16.0,
                                    "itens_contem": ["Pastel de Carne"], "quantidade": {"Pastel de Carne": 2},
                                    "nome_cliente_valido": True}, pedidos, respostas) == []
    p = pedidos[0]
    assert p["valor_itens"] == 16.0 and p["taxa_entrega"] == 0 and p["itens"][0]["id"]
    assert "Pedido registrado" in respostas[-1]                      # texto da IA mantido: fechou de verdade
    assert bot.obter_rascunho(tel)["itens"] == []                    # rascunho zerado depois de fechar


def test_confirmacao_dupla_nao_duplica(ambiente, monkeypatch):
    """'pode sim' + 'confirma': a 2ª chamada de fechar_pedido devolve o MESMO
    pedido (ja_estava_fechado), não cria outro — vale pra entrega com taxa."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha": (("adicionar_item", {"item_id": cx, "quantidade": 1}), "ok"),
        "entrega centro rua das flores 123": (("definir_entrega", {"tipo": "ENTREGA", "bairro": "Centro", "endereco": "Rua das Flores, 123"}), "ok"),
        "dinheiro": [("definir_pagamento", {"forma": "dinheiro"}), ("definir_nome", {"nome": "Murilo"}), ("ver_resumo", {}), "Total R$ 11,50. Fecha?"],
        "pode sim": (("fechar_pedido", {}), "Pedido registrado!"),
        "confirma": (("fechar_pedido", {}), "Já está registrado!"),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000002"
    _conversar(tel, ["oi", "1 coxinha", "entrega centro rua das flores 123", "dinheiro", "pode sim", "confirma"])
    pedidos = _pedidos(ambiente, tel)
    assert len(pedidos) == 1
    assert pedidos[0]["valor_total"] == 11.5 and pedidos[0]["valor_itens"] == 6.5 and pedidos[0]["bairro"] == "Centro"
    log = _log_da_mensagem(ambiente, "confirma")
    assert '"ja_estava_fechado": true' in log["ferramentas"][0]["resultado"]


def test_fechar_sem_ver_resumo_e_recusado(ambiente, monkeypatch):
    """A regra 'mostre o resumo antes de fechar' agora é código: fechar sem
    ver_resumo devolve erro e nenhum pedido é criado; a IA que disser
    'registrado' mesmo assim cai numa pergunta segura montada a partir do
    estado real do rascunho (não um texto fixo que ignora o que já foi
    informado)."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha retirada pix murilo": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                                          ("definir_pagamento", {"forma": "pix"}), ("definir_nome", {"nome": "Murilo"}), "ok"],
        "fecha": (("fechar_pedido", {}), "Pedido registrado! Já vamos providenciar."),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000003"
    respostas = _conversar(tel, ["oi", "1 coxinha retirada pix murilo", "fecha"])
    assert _pedidos(ambiente, tel) == []
    log = _log_da_mensagem(ambiente, "fecha")
    assert '"status": "precisa_confirmar"' in log["ferramentas"][0]["resultado"]
    assert "Coxinha" in respostas[-1] and "Posso fechar" in respostas[-1]


def test_entrega_sem_numero_nao_fecha(ambiente, monkeypatch):
    """Endereço só com bairro: definir_entrega não aceita e fechar_pedido recusa."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "x": [("adicionar_item", {"item_id": cx, "quantidade": 1}),
              ("definir_entrega", {"tipo": "ENTREGA", "bairro": "Centro", "endereco": "no centro mesmo"}),
              ("definir_pagamento", {"forma": "dinheiro"}), ("definir_nome", {"nome": "Murilo"}),
              ("ver_resumo", {}), ("fechar_pedido", {}), "Qual o endereço com número?"],
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000004"
    _conversar(tel, ["oi", "x"])
    assert _pedidos(ambiente, tel) == []
    r = bot.obter_rascunho(tel)
    assert r["endereco"] is None and r["bairro"] == "Centro" and "endereco_com_numero" in bot._faltando(r)


def test_carrinho_sobrevive_sem_historico(ambiente, monkeypatch):
    """O carrinho está no servidor: mesmo com histórico de contexto de 2
    mensagens, o pedido fecha com os 3 itens — a IA não precisa lembrar."""
    ambiente.collection("configuracoes").document("bot").update({"max_historico_contexto": 2})
    cx, gu, pq = _codigo("coxinha de frango"), _codigo("guarana lata"), _codigo("pastel de queijo")
    roteiro = {
        "2 coxinha": (("adicionar_item", {"item_id": cx, "quantidade": 2}), "ok"),
        "1 guarana": (("adicionar_item", {"item_id": gu, "quantidade": 1}), "ok"),
        "1 pastel de queijo": (("adicionar_item", {"item_id": pq, "quantidade": 1}), "ok"),
        "tira 1 coxinha": (("remover_item", {"item_id": cx, "quantidade": 1}), "ok"),
        "retirada dinheiro murilo": [("definir_entrega", {"tipo": "RETIRADA"}), ("definir_pagamento", {"forma": "dinheiro"}),
                                     ("definir_nome", {"nome": "Murilo"}), ("ver_resumo", {}), "resumo"],
        "sim": (("fechar_pedido", {}), "Pedido registrado!"),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000005"
    _conversar(tel, ["oi", "2 coxinha", "1 guarana", "1 pastel de queijo", "tira 1 coxinha", "retirada dinheiro murilo", "sim"])
    p = _pedidos(ambiente, tel)[0]
    nomes = {i["nome_exibicao"]: i["quantidade"] for i in p["itens"]}
    assert nomes == {"Coxinha de Frango": 1, "Guaraná Lata": 1, "Pastel de Queijo": 1}
    assert p["valor_total"] == 6.5 + 5.0 + 8.0


def test_prompt_traz_estado_do_rascunho(ambiente, monkeypatch):
    capturado = {}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        capturado["system"] = messages[0]["content"]
        return _Resp(_Msg(content="ok"))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    tel = "5535999000006"
    bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 3, bot.obter_config_bot())
    _conversar(tel, ["oi", "e aí"])
    sp = capturado["system"]
    assert "PEDIDO EM ANDAMENTO (do servidor" in sp and "3x Coxinha de Frango" in sp and "TOTAL R$ 19.50" in sp
    assert "falta para fechar: tipo_entrega, forma_pagamento" in sp
    assert "adicionar_item" in sp and "calcular_pedido" not in sp


# ---------- Fase 4: unidade das validações do rascunho ----------
def test_rascunho_validacoes(ambiente):
    cfg = bot.obter_config_bot()
    tel = "5535999000007"
    assert bot.rascunho_adicionar_item(tel, "zzzz", 1, cfg)["status"] == "erro"                 # código inválido
    assert "ESGOTADO" in bot.rascunho_adicionar_item(tel, _codigo("kibe"), 1, cfg)["motivo"]    # esgotado
    assert bot.rascunho_adicionar_item(tel, _codigo("bolinho de bacalhau"), 1, cfg)["status"] == "erro"  # só balcão
    r = bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 2, cfg)
    assert r["status"] == "ok" and r["valor_total"] == 13.0 and r["falta_para_fechar"] == ["tipo_entrega", "forma_pagamento"]
    assert r["nome_pendente"] is True
    r = bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 1, cfg)                    # soma no mesmo item
    assert r["itens"][0]["quantidade"] == 3 and r["valor_total"] == 19.5
    assert bot.rascunho_definir_pagamento(tel, "cheque", cfg)["status"] == "erro"
    assert bot.rascunho_definir_pagamento(tel, "no pix", cfg)["chave_pix"] == "pix-teste@lileamar.com.br"
    assert bot.rascunho_definir_pagamento(tel, "cartão de crédito", cfg)["forma_pagamento"] == "CARTÃO"
    r = bot.rascunho_definir_entrega(tel, "ENTREGA", "Passos", None, cfg)
    assert r["bairro"] == "Passos" and not r.get("avisos")      # sem conferência de bairro: fora da lista passa
    r = bot.rascunho_definir_entrega(tel, "ENTREGA", "são genaro", "Av. Brasil, 45", cfg)
    assert r["bairro"] == "San Genaro" and r["taxa_entrega"] == 5.0 and r["valor_total"] == 24.5
    assert bot.rascunho_fechar_pedido(tel, cfg, nome_identificado="Cadastro")["status"] == "precisa_confirmar"
    bot.rascunho_ver_resumo(tel, cfg, nome_identificado="Cadastro")
    ok = bot.rascunho_fechar_pedido(tel, cfg, nome_identificado="Cadastro")
    assert ok["status"] == "ok" and ok["valor_total"] == 24.5
    p = _pedidos(ambiente, tel)[0]
    assert p["nome_cliente"] == "Cadastro" and p["tipo_entrega"] == "ENTREGA" and p["endereco"] == "Av. Brasil, 45"
    # pedido novo depois de fechado começa do zero
    r = bot.rascunho_adicionar_item(tel, _codigo("guarana lata"), 1, cfg)
    assert [i["nome"] for i in r["itens"]] == ["Guaraná Lata"] and r["tipo_entrega"] is None


def test_fecha_sem_nome_como_cliente(ambiente):
    """Nome não bloqueia: sem definir_nome e sem cadastro, o pedido sai como 'Cliente' (nunca None)."""
    cfg = bot.obter_config_bot()
    tel = "5535999000009"
    bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "RETIRADA", None, None, cfg)
    bot.rascunho_definir_pagamento(tel, "dinheiro", cfg)
    bot.rascunho_ver_resumo(tel, cfg)
    assert bot.rascunho_fechar_pedido(tel, cfg)["status"] == "ok"
    assert _pedidos(ambiente, tel)[0]["nome_cliente"] == "Cliente"


def test_limite_de_rodadas_fecha_com_texto(ambiente, monkeypatch):
    roteiro = {"lista de novo": [("detalhar_item", {"item_id": "xxxx"})] * 20 + ["fim"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000008"
    respostas = _conversar(tel, ["oi", "lista de novo"])
    log = _log_da_mensagem(ambiente, "lista de novo")
    assert len(log["ferramentas"]) == 5 and log["chamadas_ia"] == 6 and log["observacao"] == "limite_rodadas_ferramenta"
    assert respostas[-1] == "[texto forçado]"


# ---------- Fase 3: cardápio com código no prompt ----------
def test_prompt_contem_cardapio_com_codigos(ambiente, monkeypatch):
    """O system prompt leva o cardápio com códigos; itens só-balcão ficam de
    fora; esgotado vem marcado; ingredientes NÃO vão (custo).
    Item indisponível só no online (botão "esgotar no app e WhatsApp") APARECE marcado:
    antes sumia e a IA trocava pastel por coxinha (03/11)."""
    capturado = {}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        capturado["system"] = messages[0]["content"]
        capturado["tools"] = [t["function"]["name"] for t in tools]
        return _Resp(_Msg(content="ok"))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    _conversar("5535999000010", ["oi", "tem o que?"])
    sp = capturado["system"]
    assert "CARDÁPIO DE AGORA" in sp
    assert f"[{_codigo('pastel de carne')}] Pastel de Carne — R$ 8,00" in sp
    assert "Kibe — R$ 6,50 (INDISPONÍVEL NO MOMENTO)" in sp
    assert "Bacalhau" in sp and "(INDISPONÍVEL NO MOMENTO)" in sp.split("Bacalhau", 1)[1].split(chr(10), 1)[0]
    assert "Carne moída" not in sp                # ingredientes fora do prompt
    assert "listar_cardapio" not in capturado["tools"] and "consultar_sabor" not in capturado["tools"]
    assert "detalhar_item" in capturado["tools"]
    # Tamanho (16 itens): original ~19,5k chars; Fase 3 ~16,8k (regra 0 e
    # seção 2 encolheram, cardápio entrou). As seções 3-5 (~9k) saem na
    # Fase 4. Trava de regressão: não deixar voltar a crescer.
    assert len(sp) < 17500, len(sp)


def test_item_id_resolve_por_codigo_ou_id_completo(ambiente):
    card = bot.carregar_cardapio(forcar=True)
    it = next(i for i in card if i["nome"] == "coca cola zero lata 350ml")
    assert bot._resolver_item(it["codigo"], card)["id"] == it["id"]
    assert bot._resolver_item(it["id"], card)["id"] == it["id"]
    assert bot._resolver_item(it["id"][:10], card)["id"] == it["id"]   # prefixo mais longo
    assert bot._resolver_item("zzzz", card) is None
    assert bot._resolver_item("", card) is None


def test_codigo_invalido_vira_nao_reconhecido_nunca_parecido(ambiente):
    r = bot._montar_itens_pedido([{"item_id": "naoexiste", "quantidade": 2}], "RETIRADA")
    assert r["lista_itens_tsx"] == [] and r["itens_nao_reconhecidos"] == ["naoexiste"]
    assert r["itens_confianca_baixa"] == []


def test_esgotado_e_so_balcao_recusados_por_id(ambiente):
    r = bot._montar_itens_pedido([{"item_id": _codigo("kibe"), "quantidade": 1},
                                  {"item_id": _codigo("bolinho de bacalhau"), "quantidade": 1},
                                  {"item_id": _codigo("coxinha de frango"), "quantidade": 3}], "RETIRADA")
    assert [i["nome"] for i in r["lista_itens_tsx"]] == ["3x coxinha de frango"]
    assert sorted(r["itens_indisponiveis"]) == ["bolinho de bacalhau", "kibe"]
    assert r["valor_total"] == 19.5


def test_detalhar_item(ambiente):
    d = bot.detalhar_item(_codigo("pastel de carne"))
    assert d["status"] == "ok" and d["ingredientes"] == "Carne moída temperada" and d["preco"] == 8.0
    assert bot.detalhar_item(_codigo("bolinho de bacalhau"))["status"] == "indisponivel"
    assert bot.detalhar_item("zzzz")["status"] == "nao_encontrado"


def test_caminho_legado_nome_produto_usa_apelido(ambiente):
    """Sem item_id (compatibilidade), o apelido ensinado resolve antes do fuzzy:
    'enroladinho de salsicha' → Salsicha, nunca 'presunto e queijo'."""
    r = bot._montar_itens_pedido([{"nome_produto": "enroladinho de salsicha", "quantidade": 1}], "RETIRADA")
    assert [i["nome"] for i in r["lista_itens_tsx"]] == ["salsicha"]
    assert r["itens_confianca_baixa"] == []


def test_prompt_mostra_apelido_ao_lado_do_item(ambiente, monkeypatch):
    capturado = {}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        capturado["system"] = messages[0]["content"]
        return _Resp(_Msg(content="ok"))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    _conversar("5535999000011", ["oi", "x"])
    sp = capturado["system"]
    assert "Enroladinho de Salsicha" not in sp
    linha = next(l for l in sp.splitlines() if "] Salsicha —" in l)
    assert "enroladinho de salsicha" in linha and "o cliente também chama de" in linha


def test_reconfirmar_pagamento_nao_invalida_resumo(ambiente):
    """gpt-4o-mini chama definir_pagamento de novo no turno do 'sim'. Mesmo
    valor = nada mudou = fechar_pedido continua aceitando."""
    cfg = bot.obter_config_bot()
    tel = "5535999000010"
    bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "RETIRADA", None, None, cfg)
    bot.rascunho_definir_pagamento(tel, "dinheiro", cfg)
    bot.rascunho_ver_resumo(tel, cfg)
    bot.rascunho_definir_pagamento(tel, "dinheiro", cfg)          # reconfirmação
    bot.rascunho_definir_entrega(tel, "RETIRADA", None, None, cfg)  # reconfirmação
    assert bot.rascunho_fechar_pedido(tel, cfg)["status"] == "ok"
    # mas uma mudança REAL depois do resumo ainda bloqueia
    tel2 = "5535999000011"
    bot.rascunho_adicionar_item(tel2, _codigo("coxinha de frango"), 1, cfg)
    bot.rascunho_definir_entrega(tel2, "RETIRADA", None, None, cfg)
    bot.rascunho_definir_pagamento(tel2, "dinheiro", cfg)
    bot.rascunho_ver_resumo(tel2, cfg)
    bot.rascunho_definir_pagamento(tel2, "pix", cfg)
    assert bot.rascunho_fechar_pedido(tel2, cfg)["status"] == "precisa_confirmar"   # 1ª chamada vira "resumo visto"
    assert bot.rascunho_fechar_pedido(tel2, cfg)["status"] == "ok"                  # 2ª fecha


def test_fechamento_deterministico_quando_ia_nao_fecha(ambiente, monkeypatch):
    """Resumo mostrado + 'posso fechar?' + cliente 'sim' + IA só repete o resumo
    → o servidor fecha e responde com o total. Sem confirmação explícita
    (mensagem diferente) NÃO fecha."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha retirada dinheiro": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                                        ("definir_pagamento", {"forma": "dinheiro"}), ("ver_resumo", {}),
                                        "1x Coxinha, total R$ 6,50, retirada, dinheiro. Confere? Posso fechar o pedido?"],
        "sim": [("definir_pagamento", {"forma": "dinheiro"}), ("ver_resumo", {}), "Aqui está o resumo de novo... Posso fechar?"],
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000012"
    respostas = _conversar(tel, ["oi", "1 coxinha retirada dinheiro", "sim"])
    pedidos = _pedidos(ambiente, tel)
    assert len(pedidos) == 1 and pedidos[0]["valor_total"] == 6.5
    assert respostas[-1].startswith("Pedido registrado para retirada")
    log = _log_da_mensagem(ambiente, "sim")
    assert log["observacao"] == "fechamento_deterministico"
    assert any(f["nome"] == "fechar_pedido[servidor]" for f in log["ferramentas"])

    # controle: 'sim' respondendo a OUTRA pergunta (bot não perguntou se pode fechar) não fecha
    roteiro2 = {
        "1 coxinha": [("adicionar_item", {"item_id": cx, "quantidade": 1}), "Adicionei. Quer uma bebida também?"],
        "sim": ["Qual bebida?"],
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro2))
    tel2 = "5535999000013"
    _conversar(tel2, ["oi", "1 coxinha", "sim"])
    assert _pedidos(ambiente, tel2) == []


def test_slots_obvios_pelo_servidor(ambiente, monkeypatch):
    """'retirada' e 'dinheiro' viram estado ANTES da IA, mesmo que ela não
    chame definir_*; e o prompt avisa a IA do que o servidor já registrou."""
    capturado = {}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        capturado["system"] = messages[0]["content"]
        return _Resp(_Msg(content="Certo! Como vai pagar?"))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    cfg = bot.obter_config_bot()
    tel = "5535999000014"
    bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 1, cfg)
    _conversar(tel, ["oi", "retirada"])
    assert bot.obter_rascunho(tel)["tipo_entrega"] == "RETIRADA"
    assert "o servidor acabou de registrar" in capturado["system"] and "definir_entrega" in capturado["system"]
    _conversar(tel, ["no pix"])
    r = bot.obter_rascunho(tel)
    assert r["forma_pagamento"] == "PIX"
    log = _log_da_mensagem(ambiente, "no pix")
    assert log["ferramentas"][0]["nome"] == "definir_pagamento[servidor]"
    # carrinho vazio: não age
    tel2 = "5535999000015"
    _conversar(tel2, ["oi", "retirada"])
    assert bot.obter_rascunho(tel2)["tipo_entrega"] is None


def test_saudacao_inicial_convida_pro_app_quando_configurado(ambiente):
    # "Bot divulga o app" + link configurado -> primeiro contato (que nem
    # passa pela IA, é o template mensagem_inicial) já convida com o link
    # real. Sem link configurado, mesmo com a opção ativa, não convida —
    # nunca inventa um link que não existe (mesma trava do chave_pix).
    ambiente.collection("configuracoes").document("bot").set(
        {"divulgar_app": True, "link_app": "https://lileamar-app-web.web.app"}, merge=True)
    resposta = bot.get_openai_response("oi", "5535999000019", "WPP")
    assert "https://lileamar-app-web.web.app" in resposta

    ambiente.collection("configuracoes").document("bot").set(
        {"divulgar_app": True, "link_app": ""}, merge=True)
    resposta2 = bot.get_openai_response("oi", "5535999000020", "WPP")
    assert "http" not in resposta2


def test_convite_app_pra_cliente_antigo_que_volta_depois_de_horas(ambiente, monkeypatch):
    # Caso real de produção: cliente que já tinha histórico (pediu dias
    # atrás) mandou "bom dia" — não caiu na saudação de primeiro contato e o
    # convite pro app nunca apareceu. Agora, voltando depois de horas, a
    # resposta normal da IA ganha o convite no fim; dentro da mesma sessão
    # (mensagens seguidas) não repete.
    from datetime import datetime, timezone, timedelta
    ambiente.collection("configuracoes").document("bot").set(
        {"divulgar_app": True, "link_app": "https://lileamar-app-web.web.app"}, merge=True)
    tel = "5535999000030"
    ontem = datetime.now(timezone.utc) - timedelta(days=5)
    ambiente.collection("historico_conversas").document(tel).set({"mensagens": [
        {"role": "user", "content": "oi", "timestamp": ontem},
        {"role": "assistant", "content": "Olá!", "timestamp": ontem}]})
    roteiro = {"bom dia": "Bom dia! Como posso ajudar?", "quero uma coxinha": "Qual coxinha?"}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    r1, r2 = _conversar(tel, ["bom dia", "quero uma coxinha"])
    assert "https://lileamar-app-web.web.app" in r1
    assert "http" not in r2


def test_primeiro_contato_com_pergunta_e_respondido_pela_ia(ambiente, monkeypatch):
    # Caso real de produção: cliente abriu com "Tem salgado assado de
    # salsicha?" e a saudação fixa engoliu a pergunta (nunca respondida). Só
    # "oi"/"bom dia" cai na saudação fixa; qualquer pergunta vai pra IA, com o
    # convite ao app no fim.
    ambiente.collection("configuracoes").document("bot").set(
        {"divulgar_app": True, "link_app": "https://lileamar-app-web.web.app"}, merge=True)
    roteiro = {"Tem salgado assado de salsicha?": ["Temos o Pãozinho Salsicha, R$ 7,50!"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    r = _conversar("5535999000031", ["Tem salgado assado de salsicha?"])[0]
    assert "Pãozinho Salsicha" in r and "https://lileamar-app-web.web.app" in r
    saudacao = _conversar("5535999000032", ["Bom dia!"])[0]
    assert "Como posso ajudar?" in saudacao


def test_e_so_saudacao():
    assert bot._e_so_saudacao("Bom dia") and bot._e_so_saudacao("oi, tudo bem?") and bot._e_so_saudacao("👋")
    assert not bot._e_so_saudacao("Tem salgado assado de salsicha?")
    assert not bot._e_so_saudacao("oi quero fazer um pedido")


def test_ia_diz_que_adicionou_sem_chamar_funcao_forca_retentativa(ambiente, monkeypatch):
    # Caso real de produção: cliente pediu "1 coca zero 600", a IA escreveu que
    # adicionou mas nunca chamou adicionar_item — o item ficou de fora em
    # silêncio. Agora o servidor força UMA retentativa exigindo a ferramenta.
    cz = _codigo("coca cola zero 600ml")
    estado = {"chamadas": 0, "tool_choices": []}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        estado["tool_choices"].append(tool_choice)
        estado["chamadas"] += 1
        ultimo = messages[-1]
        if tool_choice == "required":
            return _Resp(_Msg(tool_calls=[_tc("adicionar_item", {"item_id": cz, "quantidade": 1})]))
        if isinstance(ultimo, dict) and ultimo.get("role") == "tool":
            return _Resp(_Msg(content="Coca Cola Zero 600ml adicionada por R$ 8,00. Mais alguma coisa?"))
        return _Resp(_Msg(content="Adicionei a Coca Cola Zero 600ml ao seu pedido."))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    tel = "5535999000040"
    resposta = _conversar(tel, ["oi", "1 coca zero 600"])[1]
    assert "required" in estado["tool_choices"]
    assert [i["codigo"] for i in bot.obter_rascunho(tel)["itens"]] == [cz] or len(bot.obter_rascunho(tel)["itens"]) == 1
    assert "8,00" in resposta


def test_soa_como_adicao():
    assert bot._soa_como_adicao("Adicionei a Coca Zero ao seu pedido.")
    assert not bot._soa_como_adicao("Quer que eu adicione a Coca Zero?")
    assert not bot._soa_como_adicao("Vou confirmar com a equipe e adicionei uma observação.")


def test_slot_obvio_com_pontuacao_no_final(ambiente, monkeypatch):
    # Caso real de produção: cliente respondeu "Dinheiro." (com ponto) e o
    # regex do slot não batia por causa do ponto sobrando — a IA não chamou
    # definir_pagamento e o cliente teve que confirmar "pode fechar" mais
    # três vezes até o pedido fechar de verdade.
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(
        completions=types.SimpleNamespace(create=lambda **kw: _Resp(_Msg(content="Certo, mais alguma coisa?"))))))
    cfg = bot.obter_config_bot()
    tel = "5535999000017"
    bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 1, cfg)
    _conversar(tel, ["oi", "Dinheiro."])
    assert bot.obter_rascunho(tel)["forma_pagamento"] == "DINHEIRO"


def test_cancelar_pedido_esvazia_carrinho_sem_pedido_registrado(ambiente, monkeypatch):
    # Caso real de produção: cliente montou um carrinho (nunca chegou a
    # fechar_pedido) e pediu "cancelar meu pedido". cancelar_pedido_recente
    # só olha pedidos JÁ REGISTRADOS, achava "sem_pedido" e o carrinho ficava
    # intocado pra sempre — toda mensagem seguinte caía num fallback confuso
    # perguntando entrega/pagamento como se nada tivesse acontecido.
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha": [("adicionar_item", {"item_id": cx, "quantidade": 1}), "Adicionei! Mais alguma coisa?"],
        "cancelar meu pedido": (("cancelar_pedido", {}), "Cancelei seu pedido."),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000018"
    _conversar(tel, ["oi", "1 coxinha", "cancelar meu pedido"])
    assert bot.obter_rascunho(tel)["itens"] == []


def test_heuristica_nao_come_turno_legitimo():
    assert not bot._soa_como_confirmacao("A retirada está confirmada! Agora, qual será a forma de pagamento?")
    assert not bot._soa_como_confirmacao("Pagamento confirmado como PIX. A chave é x@y. Envie o comprovante do seu pedido.")
    assert bot._soa_como_confirmacao("Seu pedido foi fechado com sucesso, Murilo! 🎉")
    assert bot._soa_como_confirmacao("Pedido confirmado. Já vamos preparar.")


def test_confirmacao_explicita_fecha_mesmo_sem_ver_resumo(ambiente, monkeypatch):
    """Bot mostrou o resumo em TEXTO (sem ver_resumo) e perguntou 'posso fechar?';
    cliente 'sim'; IA chama fechar_pedido → fecha na hora (gate dispensada)."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha retirada dinheiro": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                                        ("definir_pagamento", {"forma": "dinheiro"}),
                                        "Seu pedido: 1x Coxinha, R$ 6,50, retirada, dinheiro. Confere? Posso fechar?"],
        "sim": (("fechar_pedido", {}), "Pedido registrado! Total R$ 6,50."),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000016"
    respostas = _conversar(tel, ["oi", "1 coxinha retirada dinheiro", "sim"])
    assert len(_pedidos(ambiente, tel)) == 1
    assert respostas[-1].startswith("Pedido registrado! Total R$ 6,50.")


def test_pagamento_inventado_pela_ia_e_recusado(ambiente, monkeypatch):
    """A IA chama definir_pagamento('DINHEIRO') sem o cliente ter dito nada →
    erro (pergunte). Depois o cliente diz 'pix' → aceito. (harness run 4:
    resumo saía com pagamento inventado e o pedido não fechava.)"""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha pra retirar": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                                  ("definir_pagamento", {"forma": "DINHEIRO"}), "Como vai pagar: PIX, cartão ou dinheiro?"],
        "vou pagar no pix": (("definir_pagamento", {"forma": "PIX"}), "Chave PIX enviada."),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000017"
    _conversar(tel, ["oi", "1 coxinha pra retirar"])
    assert bot.obter_rascunho(tel)["forma_pagamento"] is None
    log = _log_da_mensagem(ambiente, "1 coxinha pra retirar")
    pag = next(f for f in log["ferramentas"] if f["nome"] == "definir_pagamento")
    assert json.loads(pag["resultado"])["status"] == "erro"
    _conversar(tel, ["vou pagar no pix"])
    assert bot.obter_rascunho(tel)["forma_pagamento"] == "PIX"


def test_pergunta_de_fechamento_com_radical_vale_como_pedido_de_confirmacao():
    assert bot._ultima_resposta_pediu_confirmacao([{"role": "assistant", "content": "Posso seguir com o fechamento do seu pedido?"}])
    assert bot._ultima_resposta_pediu_confirmacao([{"role": "assistant", "content": "Confere? Posso fechar?"}])
    assert not bot._ultima_resposta_pediu_confirmacao([{"role": "assistant", "content": "Posso te ajudar com mais alguma coisa?"}])
    assert not bot._ultima_resposta_pediu_confirmacao([{"role": "assistant", "content": "Pedido fechado com sucesso!"}])


def test_prompt_lista_bairros_atendidos(ambiente, monkeypatch):
    capturado = {}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        capturado["system"] = messages[0]["content"]
        return _Resp(_Msg(content="ok"))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    _conversar("5535999000018", ["oi", "entregam no são genaro?"])
    assert "BAIRROS CONHECIDOS" in capturado["system"]
    assert "San Genaro" in capturado["system"] and "Lagoinha" in capturado["system"]


def test_endereco_preenchido_pelo_servidor(ambiente, monkeypatch):
    """Entrega + bairro definidos, bot pediu rua e número, cliente manda
    'Av. Brasil, 45' e a IA NÃO chama definir_entrega → o servidor grava o
    endereço. Mensagem que cita item do cardápio não é tratada como endereço."""
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))   # IA só ecoa, nunca chama função
    cfg = bot.obter_config_bot()
    tel = "5535999000019"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "ENTREGA", "San Genaro", None, cfg)
    _conversar(tel, ["oi", "2 coxinha de frango"])          # cita item → não vira endereço
    assert bot.obter_rascunho(tel)["endereco"] is None
    _conversar(tel, ["Av. Brasil, 45"])
    r = bot.obter_rascunho(tel)
    assert r["endereco"] == "Av. Brasil, 45" and r["bairro"] == "San Genaro"
    assert _log_da_mensagem(ambiente, "Av. Brasil, 45")["ferramentas"][0]["nome"] == "definir_entrega[servidor]"
    assert "endereco_com_numero" not in bot._faltando(r)
    # já tem endereço: outra mensagem com número não sobrescreve
    _conversar(tel, ["troco pra 50"])
    assert bot.obter_rascunho(tel)["endereco"] == "Av. Brasil, 45"


def test_ia_nao_readiciona_item_quando_cliente_pede_outro(ambiente, monkeypatch):
    """'1 guaraná lata' → IA chama adicionar_item das 2 coxinhas de novo E do
    guaraná. Servidor ignora a repetição (coxinha não foi citada) e soma só o guaraná."""
    cx, gu = _codigo("coxinha de frango"), _codigo("guarana lata")
    roteiro = {
        "quero 2 coxinha de frango": (("adicionar_item", {"item_id": cx, "quantidade": 2}), "2 coxinhas. Mais algo?"),
        "1 guaraná lata": [("adicionar_item", {"item_id": cx, "quantidade": 2}), ("adicionar_item", {"item_id": gu, "quantidade": 1}), "ok"],
        "mais 2 dessas": (("adicionar_item", {"item_id": cx, "quantidade": 2}), "ok"),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000020"
    _conversar(tel, ["oi", "quero 2 coxinha de frango", "1 guaraná lata"])
    itens = {i["id"]: i["quantidade"] for i in bot.obter_rascunho(tel)["itens"]}
    assert itens == {bot._resolver_item(cx, bot.carregar_cardapio())["id"]: 2, bot._resolver_item(gu, bot.carregar_cardapio())["id"]: 1}
    _conversar(tel, ["mais 2 dessas"])          # sem citar outro item: soma normalmente
    assert {i["quantidade"] for i in bot.obter_rascunho(tel)["itens"]} == {4, 1}


def test_ia_remonta_pedido_igual_depois_de_fechado_nao_duplica(ambiente, monkeypatch):
    """'pode sim' fechou (servidor). 'confirma' → IA remonta o carrinho igual
    (adicionar_item + definir_* + fechar_pedido) → ja_estava_fechado, 1 pedido só.
    Pedido DIFERENTE depois do fechamento continua virando pedido novo."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha retirada dinheiro": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                                        ("definir_pagamento", {"forma": "dinheiro"}), ("ver_resumo", {}),
                                        "1x Coxinha, R$ 6,50, retirada, dinheiro. Confere? Posso fechar?"],
        "sim": (("fechar_pedido", {}), "Pedido registrado!"),
        "confirma": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                     ("definir_pagamento", {"forma": "dinheiro"}), ("fechar_pedido", {}), "Já está registrado!"],
        "quero 2 coxinha": [("adicionar_item", {"item_id": cx, "quantidade": 2}), ("definir_entrega", {"tipo": "RETIRADA"}),
                                 ("definir_pagamento", {"forma": "dinheiro"}), ("ver_resumo", {}), "2x Coxinha. Posso fechar?"],
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000021"
    _conversar(tel, ["oi", "1 coxinha retirada dinheiro", "sim", "confirma"])
    assert len(_pedidos(ambiente, tel)) == 1
    log = _log_da_mensagem(ambiente, "confirma")
    fech = next(f for f in log["ferramentas"] if f["nome"] == "fechar_pedido")
    assert json.loads(fech["resultado"]).get("ja_estava_fechado") is True
    assert bot.obter_rascunho(tel)["itens"] == []          # remontagem foi limpa
    # "quero mais 2" depois de fechado = acrescentar: resposta fixa; o pedido novo é outro pedido
    fixa = _conversar(tel, ["quero mais 2 coxinha"])[-1]
    assert "já foi fechado" in fixa and "não é possível acrescentar" in fixa
    _conversar(tel, ["quero 2 coxinha", "sim"])
    assert len(_pedidos(ambiente, tel)) == 2


def test_bairro_com_cidade_grudada_nao_gera_falso_positivo(ambiente):
    # Caso real de produção: a IA mandou o bairro E a cidade juntos
    # ("Morumbi São Sebastião do Paraíso" — cliente mencionou os dois na
    # mesma frase). O nome da cidade sozinho batia quase igual com bairros
    # reais que também têm "São" no nome, inflando a pontuação aproximada
    # e fazendo um bairro que não atendemos ("Morumbi") ser aceito como
    # "atende" só por causa do pedaço da cidade grudado no termo.
    cfg = bot.obter_config_bot()
    resultado = bot.verificar_bairro_entrega("Morumbi São Sebastião do Paraíso", cfg)
    assert resultado["status"] == "nao_encontrado"


def test_bairro_preenchido_pelo_servidor(ambiente, monkeypatch):
    """Entrega definida, bot perguntou o bairro, cliente 'San Genaro' e a IA
    só CONSULTA (verificar_bairro_entrega) → o servidor grava o bairro nos dois
    caminhos (slot antes da IA; e no retorno 'atende' da consulta)."""
    cfg = bot.obter_config_bot()
    # caminho 1: slot no servidor, IA não chama nada
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    tel = "5535999000022"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "ENTREGA", None, None, cfg)
    _conversar(tel, ["oi", "San Genaro"])
    assert bot.obter_rascunho(tel)["bairro"] == "San Genaro"
    assert _log_da_mensagem(ambiente, "San Genaro")["ferramentas"][0]["nome"] == "definir_entrega[servidor]"
    _conversar(tel, ["Av. Brasil, 45"])
    assert bot.obter_rascunho(tel)["endereco"] == "Av. Brasil, 45"
    # caminho 2: mensagem que o slot não pega ("é o são genaro"), IA consulta
    roteiro = {"é o são genaro": (("verificar_bairro_entrega", {"bairro_cliente": "são genaro"}), "Entregamos sim!")}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel2 = "5535999000023"
    bot.rascunho_adicionar_item(tel2, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel2, "ENTREGA", None, None, cfg)
    _conversar(tel2, ["oi", "é o são genaro"])
    assert bot.obter_rascunho(tel2)["bairro"] == "San Genaro"
    # bairro fora da lista não grava
    tel3 = "5535999000024"
    bot.rascunho_adicionar_item(tel3, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel3, "ENTREGA", None, None, cfg)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    _conversar(tel3, ["oi", "Passos"])
    assert bot.obter_rascunho(tel3)["bairro"] is None


def test_sim_depois_do_total_fecha_mesmo_sem_pergunta(ambiente, monkeypatch):
    """Bot passou a chave PIX com 'Total: R$ 11,00' e NÃO perguntou 'posso
    fechar?'. Cliente 'sim' → fecha (a exibição do total vale como pedido de
    confirmação). Sem total na última fala, 'sim' não fecha."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha retirada": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                               "Como vai pagar?"],
        "pix": ["Chave: pix-teste@lileamar.com.br. Total: R$ 6,50. Assim que receber o comprovante, continuamos!"],
        "sim": (("fechar_pedido", {}), "Fechado!"),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000025"
    _conversar(tel, ["oi", "1 coxinha retirada", "pix", "sim"])
    assert len(_pedidos(ambiente, tel)) == 1
    roteiro2 = dict(roteiro, pix=["Chave: pix-teste@lileamar.com.br. Envie o comprovante."])
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro2))
    tel2 = "5535999000026"
    _conversar(tel2, ["oi", "1 coxinha retirada", "pix", "sim"])
    assert len(_pedidos(ambiente, tel2)) == 0


def test_bairro_fora_da_lista_passa_sem_perguntar(ambiente, monkeypatch):
    """A loja não confere bairro pelo bot: fora da lista passa direto, sem a
    pergunta do perímetro urbano e sem chamar a equipe. O bairro vai pra lista
    SEPARADA de pendentes (a oficial só recebe quando o pedido é entregue) e o
    pedido sai marcado pra equipe conferir no painel."""
    cfg = bot.obter_config_bot()
    roteiro = {"entregam na Alpinia?": (("verificar_bairro_entrega", {"bairro_cliente": "Alpinia"}), "Entregamos sim!")}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000031"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "ENTREGA", None, None, cfg)
    resp = _conversar(tel, ["oi", "entregam na Alpinia?"])
    assert "perímetro urbano" not in resp[-1]
    r = bot.obter_rascunho(tel)
    assert r["bairro"] == "Alpinia" and r["bairro_novo"] == "Alpinia" and not r["bairro_pendente"]
    atencao = ambiente.collection("historico_conversas").document(tel).get().to_dict() or {}
    assert not atencao.get("precisa_atencao")
    cfg2 = ambiente.collection("configuracoes").document("bot").get().to_dict()
    assert any(p["bairro"] == "Alpinia" for p in cfg2.get("bairros_pendentes_bot") or [])
    assert "Alpinia" not in (cfg2.get("bairros_entrega") or [])
    bot.rascunho_definir_entrega(tel, "ENTREGA", None, "Rua A, 10", cfg)
    bot.rascunho_definir_pagamento(tel, "dinheiro", cfg)
    bot.rascunho_ver_resumo(tel, cfg)
    assert bot.rascunho_fechar_pedido(tel, cfg)["status"] == "ok"
    p = _pedidos(ambiente, tel)[0]
    assert p["bairro"] == "Alpinia" and p["bairro_novo_pelo_bot"] is True


def test_ia_nao_recusa_entrega_por_bairro(ambiente, monkeypatch):
    """Mesmo que a IA diga 'não entregamos', a recusa não vai pro cliente: o
    bairro fica gravado e o pedido segue (a equipe confere e cancela se precisar)."""
    cfg = bot.obter_config_bot()
    roteiro = {"entrega em Passos": (("definir_entrega", {"tipo": "ENTREGA", "bairro": "Passos"}),
                                     "Infelizmente não entregamos em Passos, só em São Sebastião do Paraíso. Pode retirar na loja!")}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "5535999000032"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    resp = _conversar(tel, ["oi", "entrega em Passos"])
    assert "não entregamos" not in resp[-1].lower() and "perímetro urbano" not in resp[-1]
    r = bot.obter_rascunho(tel)
    assert r["bairro"] == "Passos" and r["bairro_novo"] == "Passos"


def test_parece_nome_de_bairro():
    assert bot._parece_nome_de_bairro("Alpinia")
    assert not bot._parece_nome_de_bairro("Rua Goiás 120")
    assert not bot._parece_nome_de_bairro("Avenida Monsenhor Felipe")


def test_carrinho_abandonado_expira(ambiente):
    """Caso 26/09: carrinho de 9 dias antes voltou a valer e itens que a cliente
    nunca pediu entraram no total. Parado há mais de 6h começa do zero."""
    cfg = bot.obter_config_bot()
    tel = "5535999000041"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    antigo = bot.datetime.now(bot.timezone.utc) - bot.timedelta(days=9)
    ambiente.collection("pedidos_rascunho").document(tel).set({"atualizado_em": antigo, "criado_em": antigo}, merge=True)
    assert bot.obter_rascunho(tel)["itens"] == []


def test_cancelar_com_pedido_antigo_concluido_limpa_carrinho(ambiente, monkeypatch):
    """Caso 26/09: último pedido registrado era antigo e CONCLUIDO; 'cancela'
    tem que limpar o carrinho de agora, não dizer que só a equipe cancela."""
    cfg = bot.obter_config_bot()
    tel = "5535999000042"
    ambiente.collection("pedidos").add({"telefone_cliente": tel, "status": "CONCLUIDO",
                                        "hora_pedido": bot.datetime.now(bot.timezone.utc) - bot.timedelta(days=9)})
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"pode cancelar": (("cancelar_pedido", {}), "Cancelei o que estava montando.")}))
    _conversar(tel, ["oi", "pode cancelar"])
    assert bot.obter_rascunho(tel)["itens"] == []


def test_pediu_para_falar_com_equipe_marca_atencao(ambiente, monkeypatch):
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"Por aqui não consigo conversar com eles?": ["Não consigo conectar você."]}))
    tel = "5535999000043"
    resp = _conversar(tel, ["oi", "Por aqui não consigo conversar com eles?"])
    h = ambiente.collection("historico_conversas").document(tel).get().to_dict()
    assert h.get("precisa_atencao") and h.get("tipo_atencao") == "humano"
    assert "equipe" in resp[-1].lower()


def test_nao_temos_em_pedido_com_itens_do_cardapio_forca_adicao(ambiente, monkeypatch):
    """Caso 26/09: pedido de vários itens, IA disse 'não temos' sem adicionar nada."""
    pc = _codigo("pastel de carne")
    estado = {"tool_choices": []}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        estado["tool_choices"].append(tool_choice)
        if tool_choice == "required":
            return _Resp(_Msg(tool_calls=[_tc("adicionar_item", {"item_id": pc, "quantidade": 2})]))
        if isinstance(messages[-1], dict) and messages[-1].get("role") == "tool":
            return _Resp(_Msg(content="Anotei 2 pastéis de carne!"))
        return _Resp(_Msg(content="Infelizmente não temos pastel de carne."))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    tel = "5535999000044"
    _conversar(tel, ["oi", "quero 2 pastel de carne"])
    assert "required" in estado["tool_choices"]
    assert [i["quantidade"] for i in bot.obter_rascunho(tel)["itens"]] == [2]


def test_bot_enxerga_pedido_do_app(ambiente):
    """Caso 29/09: pedido do app (número com nono dígito, campo 'telefone', dinheiro)
    era invisível pro bot, que disse 'seu pedido do app foi cancelado'."""
    wa = "553592678400"
    ambiente.collection("pedidos").add({"origem": "BOT", "telefone_cliente": wa, "status": "CANCELADO", "valor_total": 8.5,
                                        "hora_pedido": bot.datetime.now(bot.timezone.utc) - bot.timedelta(days=14)})
    ambiente.collection("pedidos").add({"origem": "APP", "telefone": "5535992678400", "status": "PENDENTE_PREPARO",
                                        "valor_total": 46.0, "forma_pagamento": "Entrega/Dinheiro",
                                        "hora_pedido": bot.datetime.now(bot.timezone.utc)})
    r = json.loads(bot.consultar_meu_pedido(wa))
    assert r["canal"] == "APP" and r["valor_total"] == 46.0 and r["status_pedido"] == "PENDENTE_PREPARO"


def test_comprovante_em_pedido_app_dinheiro_anexa_e_anota(ambiente):
    wa = "553592678401"
    _, ref = ambiente.collection("pedidos").add({"origem": "APP", "telefone": "5535992678401", "status": "PENDENTE_PREPARO",
                                                 "valor_total": 46.0, "forma_pagamento": "Entrega/Dinheiro",
                                                 "hora_pedido": bot.datetime.now(bot.timezone.utc)})
    msg = bot.registrar_comprovante(wa, "https://x/comp.jpg")
    p = ref.get().to_dict()
    assert "anexei" in msg and p["status"] == "PENDENTE_PREPARO" and p["comprovante_url"] == "https://x/comp.jpg"
    assert "parte no PIX" in p["observacao"]


def test_comprovante_em_pix_do_app_ja_pago_nao_muda_status(ambiente):
    wa = "553592678402"
    _, ref = ambiente.collection("pedidos").add({"origem": "APP", "telefone_cliente": "5535992678402", "status": "EM_PREPARO",
                                                 "valor_total": 30.0, "forma_pagamento": "PIX",
                                                 "hora_pedido": bot.datetime.now(bot.timezone.utc)})
    msg = bot.registrar_comprovante(wa, "https://x/comp.jpg")
    assert "confirmado automaticamente" in msg and ref.get().to_dict()["status"] == "EM_PREPARO"


def test_pode_mandar_entregar_conta_como_confirmacao():
    assert bot._cliente_confirmou("Pode mandar entregar")
    assert bot._variantes_telefone("553592678488") and "5535992678488" in bot._variantes_telefone("553592678488")


def test_comprovante_com_carrinho_completo_fecha_o_pedido(ambiente):
    """Caso 29/09: bot pediu comprovante antes de fechar; cliente pagou e mandou,
    mas o pedido nunca existia. Carrinho completo + PIX + comprovante = fecha."""
    cfg = bot.obter_config_bot()
    tel = "553574006700"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "RETIRADA", None, None, cfg)
    bot.rascunho_definir_pagamento(tel, "pix", cfg)
    msg = bot.registrar_comprovante(tel, "https://x/c.jpg")
    peds = _pedidos(ambiente, tel)
    assert len(peds) == 1 and peds[0]["status"] == "PENDENTE_VALIDACAO" and peds[0]["comprovante_url"] == "https://x/c.jpg"
    assert "registrado" in msg


def test_texto_exigindo_comprovante_antes_de_fechar_vira_resumo(ambiente, monkeypatch):
    cfg = bot.obter_config_bot()
    tel = "553574006701"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "RETIRADA", None, None, cfg)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"pix": ["Chave: x. Me envie o comprovante antes de prosseguirmos."]}))
    resp = _conversar(tel, ["oi", "pix"])[-1]
    assert "Posso fechar" in resp and "antes de prosseguirmos" not in resp


def test_bairro_novo_nao_some_no_definir_entrega_seguinte(ambiente, monkeypatch):
    """Caso Taíssa: o definir_entrega seguinte (com o endereço) apagava o bairro novo."""
    cfg = bot.obter_config_bot()
    tel = "553597260100"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "ENTREGA", "Alpinia", None, cfg)
    assert bot.obter_rascunho(tel)["bairro"] == "Alpinia"
    r = bot.rascunho_definir_entrega(tel, "ENTREGA", "Alpinia", "Rua A, 10", cfg)
    assert r["bairro"] == "Alpinia" and "bairro" not in r["falta_para_fechar"]
    # outro cliente, depois: o pendente vale como atendido
    tel2 = "553597260101"
    bot.rascunho_adicionar_item(tel2, _codigo("esfirra de carne"), 1, cfg)
    r2 = bot.rascunho_definir_entrega(tel2, "ENTREGA", "Alpinia", "Rua B, 5", bot.obter_config_bot())
    assert r2["bairro"] == "Alpinia" and bot.obter_rascunho(tel2)["bairro_novo"] == "Alpinia"


def test_nome_de_rua_nao_vira_bairro_pendente(ambiente):
    cfg = bot.obter_config_bot()
    tel = "553597260102"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    r = bot.rascunho_definir_entrega(tel, "ENTREGA", "Rui Barbosa", None, cfg,
                                     texto_cliente="Qual o valor da entrega na rua Rui Barbosa 505?")
    assert not bot.obter_rascunho(tel)["bairro_pendente"] and "NOME DO BAIRRO" in " ".join(r["avisos"])


def test_cliente_diz_bairro_oficial_com_pendente_aberto(ambiente, monkeypatch):
    # Rascunho aberto antes do fim da conferência de bairro (pergunta do perímetro pendente).
    cfg = bot.obter_config_bot()
    tel = "553597260103"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "ENTREGA", None, None, cfg)
    r = bot.obter_rascunho(tel)
    r["bairro_pendente"] = "Alpinia"
    bot._salvar_rascunho(tel, r, tocou=False)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    _conversar(tel, ["oi", "San Genaro! rua x 505 san genaro"])
    r = bot.obter_rascunho(tel)
    assert r["bairro"] == "San Genaro" and not r["bairro_pendente"]


def test_oferece_endereco_do_ultimo_pedido(ambiente, monkeypatch):
    """Caso real (29/09): recebeu no dia anterior na Rua Noruega 140 e o bot pediu
    tudo de novo. Agora oferece o mesmo endereço; 'sim' grava rua e bairro."""
    cfg = bot.obter_config_bot()
    tel = "553574006702"
    ambiente.collection("pedidos").add({"origem": "WHATSAPP", "telefone_cliente": tel, "status": "CONCLUIDO",
                                        "tipo_entrega": "ENTREGA", "bairro": "San Genaro", "endereco": "Rua Noruega 140",
                                        "hora_pedido": bot.datetime.now(bot.timezone.utc) - bot.timedelta(days=1)})
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"entrega": ["Qual o seu bairro e endereço?"],
                                                             "sim": ["Certo! Como vai pagar?"]}))
    resp = _conversar(tel, ["oi", "entrega"])
    assert "mesmo endereço do último pedido: Rua Noruega 140 — San Genaro" in resp[-1]
    _conversar(tel, ["sim"])
    r = bot.obter_rascunho(tel)
    assert r["bairro"] == "San Genaro" and r["endereco"] == "Rua Noruega 140" and not r["endereco_sugerido"]


def test_endereco_do_ultimo_pedido_recusado(ambiente, monkeypatch):
    cfg = bot.obter_config_bot()
    tel = "553574006703"
    ambiente.collection("pedidos").add({"origem": "WHATSAPP", "telefone_cliente": tel, "status": "CONCLUIDO",
                                        "tipo_entrega": "ENTREGA", "bairro": "San Genaro", "endereco": "Rua Noruega 140",
                                        "hora_pedido": bot.datetime.now(bot.timezone.utc) - bot.timedelta(days=1)})
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"entrega": ["Qual o seu endereço?"]}))
    _conversar(tel, ["oi", "entrega", "não, outro endereço"])
    r = bot.obter_rascunho(tel)
    assert r["bairro"] is None and not r["endereco_sugerido"]


def test_aviso_de_saida_vai_pra_conversa_existente(ambiente, monkeypatch):
    """Caso Raquel (30/09): pedido do app com nono dígito; o aviso abria uma
    conversa separada no painel. Fora da janela de 24h não envia."""
    enviados = []
    monkeypatch.setattr(bot.requests, "post", lambda url, headers=None, json=None, timeout=None:
                        enviados.append(json) or types.SimpleNamespace(status_code=200, json=lambda: {}, text=""))
    bot.salvar_historico_firestore("553597687700", "user", "Olá boa tarde")
    c = bot.app.test_client()
    r = c.post("/notificar_pronto", json={"wa_id": "5535997687700", "nome": "Raquel", "status": "saiu_entrega"})
    assert r.status_code == 200 and enviados[-1]["to"] == "553597687700"
    assert not ambiente.collection("historico_conversas").document("5535997687700").get().exists
    msgs = ambiente.collection("historico_conversas").document("553597687700").get().to_dict()["mensagens"]
    assert "saiu para entrega" in msgs[-1]["content"]
    # cliente sem conversa recente: não envia
    n = len(enviados)
    r = c.post("/notificar_pronto", json={"wa_id": "5535997000001", "nome": "X", "status": "saiu_entrega"})
    assert r.get_json()["status"] == "fora_janela_24h" and len(enviados) == n


def test_festa_nao_usa_telefone_do_cadastro(ambiente, monkeypatch):
    """Caso 01/10: cliente pediu 'cento de mini salgados' e depois 'Qual o valor?'; a IA deu
    o telefone do cadastro do sistema (o da própria loja) em vez do aviso de festa."""
    ambiente.collection("configuracoes").document("sistema").set({"telefone": "35999758057"}, merge=True)
    ambiente.collection("configuracoes").document("bot").set(
        {"aviso_encomenda_festa_ativo": True,
         "aviso_encomenda_festa_texto": "Encomenda de festa: fale com a Loja 1, 3531-5342 ou 98807-5519."}, merge=True)
    roteiro = {"Gostaria de encomendar 1 cento de mini salgados": ["Fale com a loja: 35999758057 (WhatsApp)."],
               "Qual o valor?": ["O valor é negociado: ligue 35999758057."]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "553597275200"
    resp = _conversar(tel, ["oi", "Gostaria de encomendar 1 cento de mini salgados", "Qual o valor?"])
    for r in resp[1:]:
        assert "98807-5519" in r and "35999758057" not in r


def test_ia_nao_readiciona_pedido_inteiro_a_cada_mensagem(ambiente, monkeypatch):
    """Caso real (01/10): a cada mensagem ('Ana', o endereço...) a IA readicionava
    o pedido inteiro — R$ 51 virou R$ 197,50 e a cliente cancelou."""
    cx, pc = _codigo("coxinha de frango"), _codigo("pastel de carne")
    de_novo = [("adicionar_item", {"item_id": cx, "quantidade": 3}), ("adicionar_item", {"item_id": pc, "quantidade": 1}), "ok"]
    roteiro = {"quero 3 coxinha de frango e 1 pastel de carne": de_novo, "Ana": de_novo, "E este": de_novo,
               "Rua Carlos Grau 152 San Genaro pagamento no pix": de_novo}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "553599598500"
    _conversar(tel, ["oi", "quero 3 coxinha de frango e 1 pastel de carne", "Ana", "E este",
                     "Rua Carlos Grau 152 San Genaro pagamento no pix"])
    assert sorted(i["quantidade"] for i in bot.obter_rascunho(tel)["itens"]) == [1, 3]


def test_cliente_reclama_do_resumo_limpa_o_carrinho(ambiente, monkeypatch):
    cfg = bot.obter_config_bot()
    tel = "553599598501"
    bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 6, cfg)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    resp = _conversar(tel, ["oi", "Não é isso não"])
    assert bot.obter_rascunho(tel)["itens"] == [] and "Limpei o pedido" in resp[-1]
    # reclamação sobre o endereço não limpa os itens
    bot.rascunho_adicionar_item(tel, _codigo("coxinha de frango"), 1, cfg)
    _conversar(tel, ["o endereço está errado"])
    assert len(bot.obter_rascunho(tel)["itens"]) == 1


def test_vai_ser_pix_registra_pagamento_e_sim_fecha(ambiente, monkeypatch):
    """Caso Taíssa (02/10): "Vai ser pix" não registrava o PIX (só a palavra solta), o bot
    dizia "ótima escolha" e o "sim" seguinte era recusado: o cliente confirmou 3 vezes."""
    cfg = bot.obter_config_bot()
    tel = "553597260180"
    bot.rascunho_adicionar_item(tel, _codigo("esfirra de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "RETIRADA", None, None, cfg)
    roteiro = {"Vai ser pix": ["Ótima escolha! Confere o pedido? Posso fechar?"], "Sim": (("fechar_pedido", {}), "Fechado!")}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    _conversar(tel, ["oi", "Vai ser pix"])
    assert bot.obter_rascunho(tel)["forma_pagamento"] == "PIX"
    _conversar(tel, ["Sim"])
    assert len(_pedidos(ambiente, tel)) == 1


def test_forma_pagamento_na_frase():
    f = lambda t: bot._forma_pagamento_na_frase(bot._normalizar_termo(t))
    assert f("pode ser no cartão") == "CARTAO" and f("dinheiro mesmo") == "DINHEIRO"
    assert f("pix ou cartão") is None and f("não quero pix") is None and f("pode ser pix?") is None


def _cfg_horario(ambiente):
    dias = {k: {"aberto": True, "abre": "09:00", "fecha": "18:00"} for k in ("seg", "ter", "qua", "qui", "sex")}
    dias["sab"] = {"aberto": True, "abre": "09:00", "fecha": "14:00"}
    dias["dom"] = {"aberto": False}
    # ativo=False: o horário vale como informação, sem bloquear o teste por "loja fechada agora"
    ambiente.collection("configuracoes").document("bot").set({"horario_funcionamento": {"ativo": False, "dias": dias}}, merge=True)


def test_horario_e_respondido_pelo_servidor(ambiente, monkeypatch):
    """Caso 21/10: 'Vocês ficam até que horas?' → a IA improvisou 'perto do jantar' e mandou
    ligar pro WhatsApp onde a cliente já estava. A resposta sai de Config do Bot."""
    _cfg_horario(ambiente)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    resp = _conversar("553599000050", ["oi", "Vocês ficam até que horas?"])[-1]
    assert "Segunda a sexta: 09:00 às 18:00" in resp and "Sábado: 09:00 às 14:00" in resp and "Domingo: fechado" in resp
    assert "jantar" not in resp


def test_telefone_do_proprio_whatsapp_nao_e_empurrado_ao_cliente(ambiente, monkeypatch):
    ambiente.collection("configuracoes").document("sistema").set({"telefone": "35999758057"}, merge=True)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(
        {"vocês entregam rápido?": ["Normalmente em 40 min. Se quiser confirmar, ligue ou chame no 35999758057. Posso ajudar em mais algo?"]}))
    resp = _conversar("553599000051", ["oi", "vocês entregam rápido?"])[-1]
    assert "35999758057" not in resp and "40 min" in resp


def test_endereco_da_loja_vem_do_cadastro(ambiente, monkeypatch):
    """Caso 26/10: cliente pediu o endereço, a IA inventou 'perto do Tonin' e disse que não
    tinha o endereço — que estava em Configurações > Estabelecimento."""
    ambiente.collection("configuracoes").document("sistema").set(
        {"nome": "Lileamar Salgados Loja 4", "endereco": "Avenida Monsenhor Mancini, nº 1036, Bairro Vila"}, merge=True)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    r = _conversar("553599000052", ["oi", "Me passa o endereço com numero", "É a perto do dada ou perto do tonin?"])
    for resp in r[1:]:
        assert "Avenida Monsenhor Mancini, nº 1036" in resp and "Lileamar Salgados Loja 4" in resp and "maps" in resp
    # endereço de ENTREGA do cliente não dispara a resposta da loja
    r2 = _conversar("553599000053", ["oi", "vou passar o endereço"])
    assert "Monsenhor Mancini" not in r2[-1]


def test_pastel_indisponivel_nao_vira_coxinha(ambiente, monkeypatch):
    """Caso 03/11: cliente pediu 'pastel de frango com catupiry' (esgotado no online) e a IA
    adicionou a coxinha de frango com catupiry. Agora a troca é recusada e o bot avisa
    'no momento não temos'."""
    cx = _codigo("coxinha de frango")
    ambiente.collection("cardapio").document(bot._resolver_item(_codigo("pastel de carne"), bot.carregar_cardapio())["id"])
    ambiente.collection("cardapio").add({"nome": "pastel frango com catupiry", "nome_exibicao": "Pastel Frango com Catupiry",
                                         "preco": 8.5, "categoria": "Salgados Fritos", "disponivel": True,
                                         "disponivel_online": False})
    bot.carregar_cardapio(forcar=True)
    roteiro = {"Quero 1 pastel de frango com catupiry": [("adicionar_item", {"item_id": cx, "quantidade": 1}),
                                                          "Adicionei a coxinha de frango."]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "553591526900"
    _conversar(tel, ["oi", "Quero 1 pastel de frango com catupiry"])
    assert bot.obter_rascunho(tel)["itens"] == []


def test_rascunho_parado_ha_horas_perde_a_retirada_sem_itens(ambiente):
    """Caso 03/11: sobrou 'retirada no balcão' de uma conversa antiga sem itens."""
    tel = "553591526901"
    antigo = bot.datetime.now(bot.timezone.utc) - bot.timedelta(days=5)
    ambiente.collection("pedidos_rascunho").document(tel).set(
        {"tipo_entrega": "RETIRADA", "endereco": "Retirada no balcão", "itens": [], "atualizado_em": antigo, "criado_em": antigo})
    assert bot.obter_rascunho(tel)["tipo_entrega"] is None


def test_item_indisponivel_sempre_recebe_aviso_no_momento(ambiente, monkeypatch):
    """O cliente pediu um item indisponível: a resposta tem que dizer 'no momento não temos',
    mesmo que a IA escreva outra coisa."""
    ambiente.collection("cardapio").add({"nome": "pastel frango com catupiry", "nome_exibicao": "Pastel Frango com Catupiry",
                                         "preco": 8.5, "categoria": "Salgados Fritos", "disponivel": True,
                                         "disponivel_online": False})
    bot.carregar_cardapio(forcar=True)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"Quero 1 pastel de frango com catupiry": ["Anotado! Mais alguma coisa?"]}))
    resp = _conversar("553591526902", ["oi", "Quero 1 pastel de frango com catupiry"])[-1]
    assert "No momento não temos: Pastel Frango com Catupiry" in resp


def test_conversa_nova_apos_dias_nao_retoma_a_antiga(ambiente, monkeypatch):
    """Caso 03/11: 'Oi' dias depois recebia 'Posso ajudar com mais alguma coisa?'."""
    tel = "553591526903"
    antigo = bot.datetime.now(bot.timezone.utc) - bot.timedelta(days=5)
    ambiente.collection("historico_conversas").document(tel).set({"mensagens": [
        {"role": "user", "content": "Somente o pastel", "timestamp": antigo},
        {"role": "assistant", "content": "Certo", "timestamp": antigo}], "ultima_interacao": antigo})
    visto = {}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        visto["system"] = messages[0]["content"]
        visto["n_msgs"] = len(messages)
        return _Resp(_Msg(content="Bom dia! Como posso ajudar?"))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    _conversar(tel, ["Bom dia, quero ver o cardápio"])
    assert "conversa NOVA" in visto["system"] and visto["n_msgs"] == 2   # só system + a mensagem de agora


def test_tipo_errado_e_recusado_mesmo_com_item_disponivel(ambiente, monkeypatch):
    """Caso 03/11, versão geral: cliente escreveu 'pastel' e a IA adiciona coxinha, mesmo com
    os dois disponíveis. Tipo (pastel/coxinha...) diferente do que o cliente citou é recusado."""
    cx, pc = _codigo("coxinha de frango"), _codigo("pastel de carne")
    roteiro = {"quero 2 pastel de carne": [("adicionar_item", {"item_id": cx, "quantidade": 2}),
                                           ("adicionar_item", {"item_id": pc, "quantidade": 2}), "Anotei!"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "553591526904"
    _conversar(tel, ["oi", "quero 2 pastel de carne"])
    nomes = [i["nome"] for i in bot.obter_rascunho(tel)["itens"]]
    assert nomes == ["2x pastel de carne"] or [n.split("x ")[-1] for n in nomes] == ["pastel de carne"]


def test_tipo_incompativel_nao_bloqueia_item_certo_nem_mensagem_sem_tipo(ambiente):
    c = bot.carregar_cardapio(forcar=True)
    por_nome = {i["nome"]: i for i in c}
    coxinha, pastel = por_nome["coxinha de frango"], por_nome["pastel de carne"]
    assert bot._tipo_do_item_incompativel(coxinha, "quero 1 pastel de carne", c) is True
    assert bot._tipo_do_item_incompativel(pastel, "quero 1 pastel de carne", c) is False
    assert bot._tipo_do_item_incompativel(coxinha, "sim", c) is False
    assert bot._tipo_do_item_incompativel(coxinha, "3 coxinhas e 2 pasteis", c) is False


def test_ketchup_e_maionese_so_informa_que_acompanham(ambiente, monkeypatch):
    """Sachês de ketchup/maionese vão em todos os pedidos: se o cliente pedir, o bot só informa
    (texto de Config do Bot), sem chamar a equipe, sem item e sem passar pela IA."""
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    tel = "553591526905"
    resp = _conversar(tel, ["oi", "tem ketchup e maionese?"])[-1]
    assert "já acompanham todos os pedidos" in resp
    h = ambiente.collection("historico_conversas").document(tel).get().to_dict()
    assert not h.get("precisa_atencao") and not h.get("aviso_equipe")


def test_ketchup_no_meio_do_pedido_recebe_o_aviso(ambiente, monkeypatch):
    """'2 coxinhas e ketchup': a IA ignora o ketchup → o aviso é acrescentado à resposta."""
    cx = _codigo("coxinha de frango")
    roteiro = {"quero 2 coxinha de frango e ketchup": [("adicionar_item", {"item_id": cx, "quantidade": 2}), "Anotei 2 coxinhas!"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "553591526906"
    resp = _conversar(tel, ["oi", "quero 2 coxinha de frango e ketchup"])[-1]
    assert "já acompanham todos os pedidos" in resp
    assert [i["quantidade"] for i in bot.obter_rascunho(tel)["itens"]] == [2]


def test_aviso_sache_pode_ser_desligado_e_editado(ambiente, monkeypatch):
    ambiente.collection("configuracoes").document("bot").set(
        {"aviso_sache_texto": "Ketchup e maionese vão de brinde em todo pedido!"}, merge=True)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    assert "de brinde" in _conversar("553591526907", ["oi", "quero maionese"])[-1]


def test_comprovante_pix_com_pedido_em_preparo_so_anexa(ambiente):
    """Caso 06/11: pedido PIX já EM_PREPARO quando o comprovante chegou. Não diz que 'não aguarda
    PIX', não abre aviso e anexa a imagem ao pedido sem mudar o status."""
    wa = "553599000091"
    _, ref = ambiente.collection("pedidos").add({"origem": "WHATSAPP", "telefone_cliente": wa, "status": "EM_PREPARO",
                                                 "forma_pagamento": "PIX", "valor_total": 70.0,
                                                 "hora_pedido": bot.datetime.now(bot.timezone.utc)})
    msg = bot.registrar_comprovante(wa, "https://storage.googleapis.com/b/comprovantes/c.jpg")
    p = ref.get().to_dict()
    assert "anexei ao seu pedido" in msg and "em preparo" in msg and "não está aguardando" not in msg
    assert p["status"] == "EM_PREPARO" and p["comprovante_url"].endswith("c.jpg")
    h = ambiente.collection("historico_conversas").document(wa).get()
    assert not h.exists or not (h.to_dict() or {}).get("aviso_equipe")


def test_nome_dado_depois_de_fechar_atualiza_o_pedido(ambiente):
    wa = "553599000092"
    _, ref = ambiente.collection("pedidos").add({"origem": "WHATSAPP", "telefone_cliente": wa, "status": "PENDENTE_PREPARO",
                                                 "nome_cliente": "Cliente", "valor_total": 20.0,
                                                 "hora_pedido": bot.datetime.now(bot.timezone.utc)})
    bot._atualizar_nome_do_pedido_recente(wa, "Carlos")
    assert ref.get().to_dict()["nome_cliente"] == "Carlos"
    bot._atualizar_nome_do_pedido_recente(wa, "Outro Nome")      # já tem nome real: não troca
    assert ref.get().to_dict()["nome_cliente"] == "Carlos"


def test_aviso_novo_nao_herda_dados_do_aviso_antigo(ambiente):
    wa = "553599000093"
    bot.marcar_atencao(wa, "aviso 1", tipo="pedido_falhou", dados={"resposta_suspeita": "texto antigo", "x": 1})
    bot.marcar_atencao(wa, "aviso 2", tipo="pedido_falhou", dados={"imagem_url": "https://storage.googleapis.com/b/c.jpg"})
    d = ambiente.collection("historico_conversas").document(wa).get().to_dict()["atencao_dados"]
    assert d == {"imagem_url": "https://storage.googleapis.com/b/c.jpg"}


def test_nao_pede_o_nome_de_novo_quando_ja_sabe(ambiente):
    t = "Obrigado, Maria! Resumo:\n- 1x Hamburguer\nTotal: R$ 35,50\n\nConfere? Posso finalizar? E me diz seu primeiro nome para anotar, se preferir."
    r = bot._tirar_pedido_de_nome(t)
    assert "primeiro nome" not in r and "Posso finalizar?" in r and "Total: R$ 35,50" in r
    assert bot._tirar_pedido_de_nome("Posso fechar? Me diz o nome do bairro também.") == "Posso fechar? Me diz o nome do bairro também."
    assert bot._tirar_pedido_de_nome("Qual é o seu nome?") == "Qual é o seu nome?"   # resposta inteira: não deixa vazio


def test_anotei_seu_pedido_sem_fechar_nao_abre_aviso_para_equipe(ambiente, monkeypatch):
    """Caso 06/11: 'Anotei seu pedido: 1 hambúrguer…' (itens no carrinho) acionava a trava de
    confirmação e abria 'IA disse que o pedido foi registrado…' sem necessidade."""
    hb = _codigo("pastel de carne")
    roteiro = {"1 pastel de carne": [("adicionar_item", {"item_id": hb, "quantidade": 1}), "Anotei seu pedido: 1 pastel de carne. Pronto, está registrado!"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "553599000094"
    resp = _conversar(tel, ["oi", "1 pastel de carne"])[-1]
    h = ambiente.collection("historico_conversas").document(tel).get().to_dict()
    assert "registrado" not in resp.lower() and not h.get("aviso_equipe") and not h.get("precisa_atencao")


def test_repetir_retirada_nao_gera_bronca(ambiente, monkeypatch):
    """Caso 06/11: o cliente repetiu 'Retirada' e o bot respondeu 'Você já tinha informado que seria
    retirada' (soa como bronca). Agora: 'Ok, sua retirada já foi anotada!' e segue."""
    cfg = bot.obter_config_bot()
    tel = "553599000095"
    bot.rascunho_adicionar_item(tel, _codigo("pastel de carne"), 1, cfg)
    bot.rascunho_definir_entrega(tel, "RETIRADA", None, None, cfg)
    roteiro = {"Retirada": ["Você já tinha informado que seria retirada, Maria. Agora só preciso saber a forma de pagamento: PIX, cartão ou dinheiro?"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    resp = _conversar(tel, ["oi", "Retirada"])[-1]
    assert "já tinha informado" not in resp and "Ok, sua retirada já foi anotada!" in resp and "forma de pagamento" in resp


def test_kibe_e_quibe_sao_o_mesmo_item(ambiente):
    """Caso 13/11: a cliente escreveu 'kibes' e o item se chama 'Quibe': as travas de tipo/adição
    recusaram e a IA disse que tinha adicionado."""
    c = [{"id": "q1", "nome": "quibe", "nome_exibicao": "Quibe"}, {"id": "p1", "nome": "pastel pizza", "nome_exibicao": "Pastel Pizza"},
         {"id": "e1", "nome": "esfirra carne", "nome_exibicao": "Esfirra Carne"}, {"id": "c1", "nome": "coxinha de frango", "nome_exibicao": "Coxinha de frango"}]
    quibe, coxinha = c[0], c[3]
    msg = "Gostaria de pedir 4 esfirras de carne, 4 kibes, 2 pastéis de pizza"
    assert bot._tipo_do_item_incompativel(quibe, msg, c) is False
    assert bot._adicao_permitida(quibe, "Kibe assado", [{"role": "assistant", "content": "Só fiquei em dúvida sobre o Kibe, frito ou assado?"}], {"itens": []}) is True
    assert bot._tipo_do_item_incompativel(coxinha, msg, c) is True          # trava continua barrando troca de tipo
    assert all(bot._token_parecido(a, b) for a, b in [("kibes", "quibe"), ("esfiha", "esfirra"), ("hamburger", "hamburguer")])
    assert not any(bot._token_parecido(a, b) for a, b in [("pastel", "coxinha"), ("pastel", "esfirra"), ("coxinha", "quibe")])


def test_ia_nao_pode_afirmar_adicao_de_item_recusado(ambiente, monkeypatch):
    """Item recusado pelas travas + IA escrevendo 'Adicionei…' → o texto mostra o carrinho de verdade."""
    cx, pc = _codigo("coxinha de frango"), _codigo("pastel de carne")
    roteiro = {"quero 2 pastel de carne": [("adicionar_item", {"item_id": cx, "quantidade": 2}),
                                           ("adicionar_item", {"item_id": pc, "quantidade": 2}),
                                           "Adicionei 2 coxinhas e 2 pastéis ao seu pedido!"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    resp = _conversar("553599000096", ["oi", "quero 2 pastel de carne"])[-1]
    assert "ainda não entrou no pedido" in resp and "Adicionei 2 coxinhas" not in resp and "Coxinha" not in resp


def test_reclamacao_de_pedido_recente_avisa_a_equipe_e_bloqueia_pedido(ambiente, monkeypatch):
    """Caso 13/11: 'Os kibes não vieram' → o bot disse 15x 'vou avisar a equipe' sem avisar, prometeu
    entrega sem taxa e montou pedido novo. Agora: alerta real + ferramentas de pedido bloqueadas."""
    wa = "553599000097"
    ambiente.collection("pedidos").add({"origem": "WHATSAPP", "telefone_cliente": wa, "status": "CONCLUIDO", "valor_total": 77.0,
                                        "hora_pedido": bot.datetime.now(bot.timezone.utc) - bot.timedelta(hours=1)})
    cx = _codigo("coxinha de frango")
    roteiro = {"Os kibes não vieram": [("adicionar_item", {"item_id": cx, "quantidade": 4}), "Sinto muito! A equipe vai resolver."]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    _conversar(wa, ["oi", "Os kibes não vieram"])
    h = ambiente.collection("historico_conversas").document(wa).get().to_dict()
    assert h["precisa_atencao"] and h["tipo_atencao"] == "humano" and "Reclamação" in h["motivo_atencao"]
    assert bot.obter_rascunho(wa)["itens"] == []        # nada de pedido novo durante a reclamação


def test_troco_vai_pra_observacao_do_pedido(ambiente, monkeypatch):
    cfg = bot.obter_config_bot()
    tel = "553599000098"
    bot.rascunho_adicionar_item(tel, _codigo("pastel de carne"), 1, cfg)
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    _conversar(tel, ["oi", "Ok será em dinheiro, favor trazer troco para 100"])
    assert "Troco para R$ 100" in (bot.obter_rascunho(tel).get("observacao") or "")


def test_rua_com_dois_pontos_nao_vira_bairro():
    assert bot._e_nome_de_rua_na_mensagem("Maria Souza Lima", "Rua: Maria Souza Lima, 50") is True


def test_aviso_de_indisponivel_por_linha_e_com_plural(ambiente):
    """Teste real 13/11: "esfirra de frango" não pode anunciar também "Esfirra Carne"; "esfirras de carne"
    (plural) tem que anunciar."""
    c = [{"id": "e1", "nome": "esfirra carne", "nome_exibicao": "Esfirra Carne", "disponivel": True, "disponivel_online": False},
         {"id": "e2", "nome": "esfirra frango catupiry", "nome_exibicao": "Esfirra Frango Catupiry", "disponivel": True, "disponivel_online": False},
         {"id": "h1", "nome": "hamburguer", "nome_exibicao": "Hamburguer", "disponivel": False},
         {"id": "c1", "nome": "coxinha de frango com catupiry", "nome_exibicao": "Coxinha de frango com catupiry"}]
    nomes = lambda m: sorted(x["nome_exibicao"] for x in bot._indisponiveis_pedidos_na_mensagem(m, c))
    assert nomes("1 hambúrguer\n1 esfirra de frango\n1 coxinha c/ catupiry") == ["Hamburguer"]
    assert nomes("quero 4 esfirras de carne, 2 hamburgueres") == ["Esfirra Carne", "Hamburguer"]
    assert nomes("quero 2 coxinhas de frango com catupiry") == []


def test_pedido_claro_nao_pede_permissao_pra_adicionar(ambiente, monkeypatch):
    """Teste real 13/11: "quero 4 kibes" → a IA perguntava "Já posso adicionar?" sem adicionar. Força a adição."""
    pc = _codigo("pastel de carne")
    estado = {"tool_choices": []}
    def create(model, messages, tools=None, tool_choice=None, timeout=None, **_k):
        estado["tool_choices"].append(tool_choice)
        if tool_choice == "required":
            return _Resp(_Msg(tool_calls=[_tc("adicionar_item", {"item_id": pc, "quantidade": 4})]))
        if isinstance(messages[-1], dict) and messages[-1].get("role") == "tool":
            return _Resp(_Msg(content="Adicionei 4 pastéis de carne. Mais alguma coisa?"))
        return _Resp(_Msg(content="Já posso adicionar 4 pastéis de carne para você?"))
    monkeypatch.setattr(bot, "openai", types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create))))
    tel = "553599000099"
    _conversar(tel, ["oi", "quero 4 pastel de carne"])
    assert "required" in estado["tool_choices"] and [i["quantidade"] for i in bot.obter_rascunho(tel)["itens"]] == [4]


def test_sabor_errado_do_mesmo_tipo_e_recusado(ambiente):
    """Teste real 13/11: "2 pastéis de carne" → a IA adicionou Pastel Palmito."""
    c = [{"id": "a", "nome": "pastel carne", "nome_exibicao": "Pastel Carne"}, {"id": "b", "nome": "pastel palmito", "nome_exibicao": "Pastel Palmito"},
         {"id": "d", "nome": "pastel carne e queijo", "nome_exibicao": "Pastel Carne e Queijo"}, {"id": "e", "nome": "pastel queijo", "nome_exibicao": "Pastel Queijo"}]
    carne, palmito, carne_queijo, queijo = c
    assert bot._sabor_incompativel(palmito, "2 pastéis de carne", c) is True
    assert bot._sabor_incompativel(carne, "2 pastéis de carne", c) is False
    assert bot._sabor_incompativel(queijo, "pastel de carne e queijo", c) is True
    assert bot._sabor_incompativel(carne_queijo, "pastel de carne e queijo", c) is False
    assert bot._sabor_incompativel(palmito, "2 pastéis, 1 de carne e 1 de palmito", c) is False   # sem sabor na mesma parte: não bloqueia


def test_sabor_sem_a_palavra_do_tipo_na_linha_nao_e_bloqueado(ambiente):
    """17/11 (teste real): "Um pastel de carne / Um pastel de queijo / Um de frango com catupiry" -
    a 3a linha omite 'pastel'; a trava recusava o Pastel Frango com Catupiry."""
    c = [{"id": "a", "nome": "pastel carne", "nome_exibicao": "Pastel Carne"}, {"id": "q", "nome": "pastel queijo", "nome_exibicao": "Pastel Queijo"},
         {"id": "f", "nome": "pastel frango com catupiry", "nome_exibicao": "Pastel Frango com Catupiry"},
         {"id": "e", "nome": "esfirra frango", "nome_exibicao": "Esfirra Frango"}, {"id": "p", "nome": "pastel palmito", "nome_exibicao": "Pastel Palmito"}]
    msg = "Um pastel de carne\nUm pastel de queijo\nUm de frango com catupiry"
    assert bot._sabor_incompativel(c[2], msg, c) is False
    # sabor de OUTRO tipo continua nao valendo: o "frango" da esfirra nao libera o pastel de frango
    assert bot._sabor_incompativel(c[2], "2 pastéis de carne e 3 esfirras de frango com catupiry", c) is True
    assert bot._sabor_incompativel(c[4], msg, c) is True


def test_nome_generico_nao_vira_nome_do_cliente(ambiente):
    cfg = bot.obter_config_bot()
    for n in ("cliente", "Cliente", "sem nome", "não informado"):
        assert bot.rascunho_definir_nome("553599000100", n, cfg)["status"] == "erro"
    assert bot.rascunho_definir_nome("553599000100", "Maria", cfg)["status"] == "ok"


def test_sabor_nao_bloqueia_varios_itens_do_mesmo_tipo_na_mesma_mensagem(ambiente):
    """Teste real 13/11: "2 pastéis de pizza e 2 pastéis de carne" — a 1ª versão da trava de sabor
    recusava o de pizza por causa da linha do de carne."""
    c = [{"id": "a", "nome": "pastel carne", "nome_exibicao": "Pastel Carne"}, {"id": "b", "nome": "pastel pizza", "nome_exibicao": "Pastel Pizza"},
         {"id": "d", "nome": "pastel queijo", "nome_exibicao": "Pastel Queijo"}, {"id": "p", "nome": "pastel palmito", "nome_exibicao": "Pastel Palmito"}]
    msg = "4 kibes, 2 pastéis de pizza, 2 espetos de frango e 2 pastéis de carne"
    assert not bot._sabor_incompativel(c[0], msg, c) and not bot._sabor_incompativel(c[1], msg, c)
    assert bot._sabor_incompativel(c[3], msg, c) is True


def test_travas_nunca_bloqueiam_item_que_o_cliente_escreveu_cardapio_real(ambiente):
    """Contra o CARDÁPIO REAL (tests/snapshot.json, gerado por snapshot_producao.py): nenhuma trava de
    adição pode recusar um item quando o cliente escreve o nome dele — sozinho ou junto de outro item do
    mesmo tipo. Foi assim que o "kibe"/"Quibe" e o "pastel de carne"+"pastel de pizza" escaparam."""
    import json as _json
    caminho = os.path.join(os.path.dirname(__file__), "snapshot.json")
    if not os.path.exists(caminho):
        pytest.skip("sem tests/snapshot.json (rode tests/snapshot_producao.py)")
    docs = _json.load(open(caminho, encoding="utf-8"))["colecoes"]["cardapio"]
    c = []
    for did, d in docs.items():
        it = dict(d); it["id"] = did
        c.append(it)
    nome = lambda i: i.get("nome_exibicao") or i.get("nome") or ""
    ruins = []
    for i in c:
        msg = "quero 2 " + nome(i)
        if bot._tipo_do_item_incompativel(i, msg, c) or bot._sabor_incompativel(i, msg, c):
            ruins.append(nome(i))
    por_tipo = {}
    for i in c:
        por_tipo.setdefault(bot._palavra_tipo(i), []).append(i)
    for its in por_tipo.values():
        for a in its:
            for b2 in its:
                if a is b2:
                    continue
                msg = "2 " + nome(a) + ", 3 " + nome(b2)
                for x in (a, b2):
                    if bot._sabor_incompativel(x, msg, c) or bot._tipo_do_item_incompativel(x, msg, c):
                        ruins.append(nome(x) + " | " + msg)
    assert not ruins, ruins[:5]


def test_pergunta_de_pedido_inexistente_com_carrinho_aberto_e_respondida(ambiente, monkeypatch):
    """Teste real 16/11: 'meu pedido já saiu para entrega?' sem pedido fechado e com carrinho aberto → o bot
    repetia o resumo do carrinho 4x, ignorando a pergunta."""
    cfg = bot.obter_config_bot()
    tel = "553599000101"
    bot.rascunho_adicionar_item(tel, _codigo("pastel de carne"), 1, cfg)
    roteiro = {"O meu pedido já saiu para entrega": [("consultar_meu_pedido", {}), "Seu pedido foi registrado e já saiu para entrega!"]}
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    resp = _conversar(tel, ["oi", "O meu pedido já saiu para entrega"])[-1]
    assert "Não encontrei nenhum pedido seu já registrado" in resp and "ainda não foi fechado" in resp and "Pastel" in resp


PERGUNTAS_DE_PRAZO_REAIS = [
    "Quanto tempo?", "Sabe me dizer quanto tempo", "Vai demorar muito",
    "Boa tarde! Vai demorar muito?  12:30h eu preciso sair para trabalhar...",
    "qual o tempo de entrega ?", "Qual o prazo de entrega?", "Quanto tempo para entregar 2 pastel ?",
    "Pra entrega de salgado é qual tempo porfavor?", "Fiz um pedido sabe me informar o tempo de entrega?",
    "Fiz o pedido pelo app mas não consegui ver qual a estimativa de tempo pra entregar",
    "Fiz o pedido pelo link agora porém não tem o tempo para entrega. Pode me informar porfavor.",
]


def test_prazo_do_pedido_e_resposta_fixa_do_servidor(ambiente, monkeypatch):
    """Clientes perguntavam 'quanto tempo?' e a IA inventava '30 a 45', '40 a 60 minutos'. A resposta
    agora é fixa (até 40 min + acompanhar na aba Pedidos), igual pra qualquer jeito de perguntar."""
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({}))
    for i, pergunta in enumerate(PERGUNTAS_DE_PRAZO_REAIS):
        resp = _conversar(f"5535990001{i:02d}", ["oi", pergunta])[-1]
        assert "até 40 minutos" in resp and "aba Pedidos" in resp, (pergunta, resp)
        assert "30" not in resp and "60" not in resp


def test_prazo_nao_atrapalha_status_nem_pedido(ambiente, monkeypatch):
    """'já saiu pra entrega?', 'me avise quando sair' e 'quero 2 coxinhas' NÃO são pergunta de prazo."""
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"outra coisa": ["resposta da ia"]}))
    for i, frase in enumerate(["O meu pedido já saiu para entrega", "Quando sair para entrega me avise",
                               "Avise-me quando estiver pronto", "quero 2 coxinhas de frango", "vocês entregam rápido?"]):
        resp = _conversar(f"5535990002{i:02d}", ["oi", frase])[-1]
        assert "até 40 minutos para ficar pronto" not in resp, (frase, resp)


def test_prazo_pode_ser_editado_e_desligado(ambiente, monkeypatch):
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"quanto tempo": ["resposta da ia"]}))
    ambiente.collection("configuracoes").document("bot").set({"aviso_prazo_texto": "Uns 25 minutinhos!"}, merge=True)
    assert "25 minutinhos" in _conversar("553599000300", ["oi", "quanto tempo?"])[-1]
    ambiente.collection("configuracoes").document("bot").set({"aviso_prazo_ativo": False}, merge=True)
    assert "25 minutinhos" not in _conversar("553599000301", ["oi", "quanto tempo?"])[-1]


def test_acrescentar_depois_de_fechado_resposta_fixa_e_aviso_no_fechamento(ambiente, monkeypatch):
    """Caso real 16/11: pedido fechado e o cliente pediu 'tem como acrescentar um pastel?' — a IA abriu
    carrinho paralelo e o cliente se perdeu. Agora: resposta fixa, sem carrinho novo; e o fechamento
    já avisa que depois de fechado não dá pra acrescentar."""
    cx = _codigo("coxinha de frango")
    roteiro = {
        "1 coxinha retirada dinheiro": [("adicionar_item", {"item_id": cx, "quantidade": 1}), ("definir_entrega", {"tipo": "RETIRADA"}),
                                        ("definir_pagamento", {"forma": "dinheiro"}), ("ver_resumo", {}),
                                        "1x Coxinha, R$ 6,50, retirada, dinheiro. Confere? Posso fechar?"],
        "sim": (("fechar_pedido", {}), "Pedido registrado!"),
    }
    monkeypatch.setattr(bot, "openai", _fake_openai_factory(roteiro))
    tel = "553599000400"
    r = _conversar(tel, ["oi", "1 coxinha retirada dinheiro", "sim"])
    assert "Pedido registrado" in r[-1] and "não pode receber novos itens" in r[-1]
    for frase in ["Tem como acrescentar um pastel de frango pf", "E pra por junto", "esqueci de pedir uma coca", "Mais esses"]:
        resp = _conversar(tel, [frase])[-1]
        assert "já foi fechado" in resp and "não é possível acrescentar" in resp, (frase, resp)
        assert bot.obter_rascunho(tel)["itens"] == []
    assert len(_pedidos(ambiente, tel)) == 1


def test_acrescentar_sem_pedido_recente_nao_dispara(ambiente, monkeypatch):
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({"quero acrescentar": ["resposta da ia"]}))
    resp = _conversar("553599000401", ["oi", "quero acrescentar"])[-1]
    assert "já foi fechado" not in resp


def test_agradecimento_nao_mexe_no_carrinho(ambiente, monkeypatch):
    """16/11: 'Tá bom obg' fez a IA tentar adicionar item. Agradecimento puro bloqueia ferramentas de pedido."""
    cx = _codigo("coxinha de frango")
    monkeypatch.setattr(bot, "openai", _fake_openai_factory({
        "tá bom obg": [("adicionar_item", {"item_id": cx, "quantidade": 1}), "adicionei"]}))
    tel = "553599000402"
    _conversar(tel, ["oi", "tá bom obg"])
    assert bot.obter_rascunho(tel)["itens"] == []
