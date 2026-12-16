# /help [topic]

Tell the operator which protocols they can invoke here, and what each one is for, in one narration they can act on.

## Without a topic

1. Call `list_protocols`. It is the whole answer's source: what resolves
   for *this* agent, in *this* fold. Don't list protocols from memory, from
   this file, or from another fold.
2. Narrate one line per protocol, grouped by namespace in search order:
   **fold** (this project's), **home** (the operator's), **brane** (the
   built-ins). Omit an empty group. Each line is the `/name`, written bare so
   the app links it, and what it is for in a clause, taken from its
   `description`. Where that says too little to act on, read the protocol
   (`read_protocol`, `no_prelude: true`) rather than guess.
3. Show precedence. When a name has more than one entry in `layers`, the
   first is in force: say so on its line ("shadows /brane.review"), so the
   operator knows `/review` here is not the built-in, and that the built-in is
   still reachable by its qualified name.
4. Mark what binds only a role: `keeper`, `twin`, `worker`, and any
   protocol whose name matches a role. Leave out `prelude`, which no one
   invokes.
5. If `ignored` lists files awaiting approval, end with them: each path, and
   that `brane protocol approve <path>`, or the app's banner, puts it in
   force. Other ignored files get one line saying why.

Keep it to the list. One closing line is enough on how to get more:
`/help <topic>`, or typing `/` in the app, which offers the same names as
you type.

## With a topic

`/help review` asks about one protocol, or about a theme ("/help
memory search"). Resolve it as `read_protocol` would. For a protocol, read
it and answer three things in a short paragraph each: when to use it, what
the agent will do, and what the operator must supply or decide. Mention its
layers if there is more than one. For a theme, name the protocols that bear
on it and why, then stop.

## Prevent default

Your harness may have a `/help` of its own. Over the LIVE loop this
protocol is the only handler: answer by narration, about brane's
protocols, and don't also print your agent's built-in help.
