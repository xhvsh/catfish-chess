<p align="center">
  <img src="public/icon.svg" width="112" alt="Catfish logo">
</p>

<h1 align="center">Catfish Chess</h1>

<p align="center">A dashboard and Stockfish bot for the Android chess app Checkmate. It runs on your own PC.</p>

## Download and install

You need Windows and [Node.js 22 or newer](https://nodejs.org).

1. Download `catfish-chess-1.0.0.zip` from the [latest release](https://github.com/xhvsh/catfish-chess/releases/latest).
2. Unpack it.
3. Open **`Start Catfish.cmd`**.

The first start downloads Stockfish 19 (about 80 MB) from its official release. Then the dashboard opens at
<http://localhost:8787>. Keep the console window open while you play.

If you clone the repository, start it the same way. The first start also installs the one package it needs.

## First game

With no account saved, Catfish creates a guest account with 2000 Elo. You can also sign in with Google or email, or add
another guest with a starting rating from 400 to 3000.

Pick a time control and press **Queue**. Turn on **Auto queue** to keep playing.

## What it does

- Plays bullet, blitz and rapid games by itself, on one or several accounts
- Shows the live board, clocks, evaluation and moves
- Lets you take over and play yourself, with premoves and arrows
- Keeps your history, rating chart and replays
- Shows the world and country rankings
- Has chats, profile pictures and names in one place
- Carries on a running game after a restart

## Can I get banned?

No. Checkmate has no ban system, so you cannot lose your account. In rare cases, if you really overdo it, your Elo might
be reset or you might be left out of the leaderboards. You can still play as before.

## Your data

Everything is stored in the `data` folder on your PC. It holds the login tokens of your accounts, so never share it.
To update, unpack the new version and move your `data` folder into it.

## Help

- **Setup did not finish:** check your internet connection and open `Start Catfish.cmd` again.
- **Google sign-in does not open:** use <http://localhost:8787>, not `127.0.0.1`.
- **You have your own Stockfish:** set `STOCKFISH_PATH` to its file.

Questions or other issues? Message **xhvsh** on Discord or open an [issue](https://github.com/xhvsh/catfish-chess/issues).

## Contributing

Issues and pull requests are welcome. Run `npm test` before you open one.

## License

[Catfish Chess License](LICENSE): you can read it, run it for yourself and contribute. You cannot reuse the code or
design, or publish your own version. The parts made by others are listed in [THIRD_PARTY.md](THIRD_PARTY.md).

Catfish Chess is not affiliated with Checkmate or Splend Apps.
