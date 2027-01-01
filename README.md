# vibe-manufacturing

An MCP server that lets an AI assistant price things to be made, check part stock and fill your cart at a manufacturer.
It runs on your own computer, signed in as you. **It can't order or pay:** you do that on the manufacturer's website.

| Manufacturer | What it does |
|---|---|
| JLCPCB | 2 and 4 layer boards, with or without assembly: price, shipping, part stock, cart |
| JLC3DP, through JLCPCB | 3D prints in resin, nylon, plastic and metal: materials, finishes, price, shipping, cart |
| JLCCNC, through JLCPCB | CNC parts in metal and plastic: materials, finishes, tolerances, price, shipping, cart |

JLC3DP and JLCCNC share JLCPCB's sign-in, cart and orders, so they count as one manufacturer here.

## Install

Needs Node 22.13 or newer, and Chrome, Edge, Brave or Chromium for signing in. So far it has only been tried on a Mac.

```sh
git clone https://github.com/matthewthomas94/vibe-manufacturing.git
cd vibe-manufacturing
npm install
```

Then add it to your assistant. In Claude Code, from that folder:

```sh
claude mcp add --scope user vibe-manufacturing -- node "$PWD/server.mjs"
```

In apps with a JSON settings file, use the full path to `server.mjs`:

```json
{
  "mcpServers": {
    "vibe-manufacturing": { "command": "node", "args": ["/full/path/to/vibe-manufacturing/server.mjs"] }
  }
}
```

Then ask for something like "quote this STEP file in black nylon, 3 of them, shipped to the US".

## Signing in

`sign_in` opens a browser window on the manufacturer's own sign-in page. You sign in there, and the window closes itself.
The server never sees your password. It keeps that manufacturer's cookies, encrypted, in `~/.vibe-manufacturing` and sends
them only to the manufacturer. `sign_out` forgets them. Prices for bare boards, 3D prints and CNC parts work without signing in,
and so does part stock.

## Good to know

- **Unofficial.** Not made or endorsed by any manufacturer. It uses the same private requests as their websites, so it can
  stop working without notice, and a manufacturer can close accounts under its own terms.
- **Early days.** Board, 3D print and CNC prices matched the manufacturers' own pages when checked. Saving boards, 3D
  prints and CNC parts to a real cart works, and so does editing prints and CNC parts there. Editing a board in a real cart, signing in through the window, `remove_from_cart` and a real `cancel_order` haven't been tried yet.
- **Uploads.** Quotes send your design files to the manufacturer. `check_bom` sends only part numbers.
- **Cart.** Saving needs the exact total you agreed to. `save_pcb_to_cart` works for assembled boards, and refuses if a part is missing.
  Saving goes ahead under the manufacturer's terms of use, as on its website.
- **Editing the cart.** `edit_cart_item` changes an item in place, like Edit Order in the cart, and shows the old and new total
  before it saves. Boards: quantity, colour, thickness, finish, copper, Gerber, BOM and placement files. 3D prints and CNC parts: material,
  colour, finish, tolerance, build time and quantity, but not the model. Editing prices the item again at today's prices.
  It refuses items with settings it can't keep, such as threads or a remark.
- **Orders.** `view_orders` lists what you've ordered and whether each can still be cancelled. `cancel_order` cancels one only before
  production starts, which is the manufacturer's own rule. It can't be undone, and the refund is up to the manufacturer. A board's
  assembly is cancelled with the board.
- **3D prints and CNC.** One body per file: `part_options` lists what each process can make. Threads, inserts, engraving or
  other work that needs a drawing isn't covered, nor are CNC tolerances tighter than the ones listed. The manufacturer
  reviews each part after you order and can change the price.
- **Part rotation isn't checked.** Open the review link in the quote before you order.
- Quotes with assembly can take a minute. If your assistant gives up sooner, raise its MCP tool timeout.

## Adding a manufacturer

Add a folder to `manufacturers/` and list it in `server.mjs`. Its `index.mjs` exports the functions the tools call:
`quote`, `addToCart`, `partOptions`, `quotePart`, `addPartToCart`, `listCart`, `editCartItem`, `removeFromCart`, `listOrders`, `cancelOrder`, `findPart`, `checkBom`, `signedInNow`, and `signIn` with the page to open
and how to recognise and keep a sign-in. Another way of making parts, such as sheet metal, also needs adding to
`process` in `server.mjs`.

Built on [API Anything](https://github.com/goodnight000/api-anything).

MIT licensed. See [LICENSE](LICENSE).
