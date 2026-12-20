# CoTexto — Editor Colaborativo em Tempo Real

Editor de texto onde várias pessoas escrevem **ao mesmo tempo no mesmo
documento**, veem o cursor uma da outra, comentam trechos e têm histórico
de versões. Feito pra estudar como esse tipo de sistema funciona por dentro:
**Node puro, zero dependência externa** — nem WebSocket nem sincronização
vieram de biblioteca, está tudo implementado na mão neste repositório.

## Como rodar

Precisa só do Node (18 ou mais novo). Não tem `npm install`, porque não tem
dependência nenhuma.

```bash
node server.js
# CoTexto ouvindo em http://localhost:4318
```

Abre `http://localhost:4318` no navegador. Pra testar a colaboração, abre em
**duas abas** (ou dois navegadores) e entra com contas diferentes:

| usuário  | senha    | papel no documento de exemplo |
|----------|----------|-------------------------------|
| `victor` | `123456` | dono                          |
| `ana`    | `123456` | editora                       |
| `leo`    | `123456` | leitor (lê e comenta)         |

Digita nos dois lados ao mesmo tempo, inclusive no mesmo ponto do texto:
ninguém perde o que escreveu e os dois lados terminam com o mesmo texto.

Pra rodar os testes (sobe o servidor de verdade e conecta clientes reais):

```bash
npm test
```

## O que tem

- **Edição simultânea** de 2+ pessoas, com convergência garantida (CRDT).
- **Presença**: quem está no documento, com avatar colorido.
- **Cursores remotos**: você vê onde cada pessoa está digitando, com nome e
  seleção destacada na cor dela.
- **Permissões por documento**: dono (tudo), editor (edita e comenta),
  leitor (lê e comenta, não edita). A regra é conferida no servidor, não só
  escondida na tela.
- **Comentários** com citação do trecho selecionado e marcar como resolvido.
- **Histórico de versões**: cada alteração vira uma revisão; dá pra ver o
  texto de qualquer versão e restaurar (restaurar cria uma revisão nova,
  nunca apaga o passado).
- **Persistência em arquivo** (`data/db.json`), com escrita atômica: escreve
  num arquivo temporário e renomeia, então uma queda no meio da escrita não
  corrompe o banco. Apagar a pasta `data/` zera tudo e recria o exemplo.
- **Conta com senha** guardada com scrypt e sessão por token (só o hash do
  token fica no banco).

## Como a sincronização funciona (a parte interessante)

O problema clássico: duas pessoas digitam ao mesmo tempo. Se o sistema
guardasse só "o texto inteiro", quem salvasse por último apagaria o trabalho
do outro. A solução aqui é um **CRDT** (Conflict-free Replicated Data Type)
simplificado, no estilo RGA, em `src/crdt.js` — o mesmo arquivo roda no
servidor e no navegador.

A ideia em três pontos:

1. **Cada caractere é um nó com identidade própria**: `id = site:contador`
   (quem digitou + relógio lógico de Lamport). O nó também guarda o "pai":
   o caractere que estava logo antes dele quando foi digitado.
2. **Apagar não apaga**: marca `deleted: true` (um "túmulo"). Assim dá pra
   apagar um caractere que a outra pessoa ainda nem recebeu — quando ele
   chegar, já nasce apagado.
3. **A ordem do texto é calculada, não armazenada**: anda pela árvore a
   partir da raiz, com os filhos de cada nó ordenados por contador (maior
   primeiro, desempate pelo site). Como todo mundo usa a mesma regra e as
   operações são idempotentes (aplicar duas vezes = aplicar uma), as
   réplicas **convergem pro mesmo texto** mesmo recebendo as operações em
   ordens diferentes. É isso que os testes provam, inclusive com operações
   entregues embaralhadas e duplicadas.

Uma palavra digitada de uma vez vira uma corrente de nós (cada letra é filha
da anterior), então duas palavras digitadas ao mesmo tempo no mesmo lugar
não se misturam letra a letra.

### Limitações honestas desta versão educacional

- O histórico guarda o texto inteiro de cada revisão (simples de entender,
  mas gastaria disco num sistema real — lá se guardaria só a operação).
- Os túmulos dos caracteres apagados nunca são coletados; o documento só
  cresce por dentro.
- Em casos raros de inserções concorrentes em posições vizinhas, o RGA pode
  intercalar trechos de um jeito que não é o que nenhum dos dois digitou
  (anomalia conhecida do algoritmo; algoritmos mais novos tratam isso).
- Sem reconexão automática com fila offline: caiu a conexão, recarrega a
  página. O estado no servidor continua certo.
- As contas de exemplo têm senha conhecida — é pra estudo local, não pra
  publicar na internet do jeito que está.

## Estrutura

```
server.js            servidor HTTP + API + salas de colaboração
src/crdt.js          o CRDT (roda no servidor E no navegador)
src/ws.js            WebSocket RFC 6455 implementado na mão
public/index.html    tela de login + app
public/styles.css    visual (papel quente, tinta, coral)
public/app.js        front: diff do textarea, presença, comentários, histórico
test/run-tests.js    testes de ponta a ponta com clientes reais
data/db.json         banco em arquivo (criado na primeira execução)
```

O WebSocket (`src/ws.js`) também é manual: handshake com SHA-1, leitura de
frames com máscara do cliente, fragmentação, ping/pong e fechamento — umas
150 linhas comentadas. Vale ler junto com a RFC 6455 pra ver o protocolo
acontecendo.

## Variáveis de ambiente

- `PORT` — porta do servidor (padrão `4318`; `0` = porta livre qualquer).
- `DATA_DIR` — onde fica o `db.json` (padrão `./data`).
