PokeRogue Co-op: host a game from your PC
==========================================

1. Unzip this folder anywhere (all of it, not just Start.bat).
2. Double-click Start.bat.
   - Windows may warn about a downloaded file: "More info" > "Run anyway".
   - The game opens in your browser, and the window shows a link for your friend
     (already copied: paste it into your chat).
3. In the game: Co-op > Host a game. Send the code to your friend.
4. Your friend opens the link and chooses Co-op > Join a game.

Keep the black window open while you play. Close it to stop.

Good to know
------------
- The game asks you to make an account (a name and a password) the first time. Your
  friend makes their own on the link you send. Everyone's Pokemon (the dex, candies,
  eggs, unlocks) and saved runs are kept in the "saves" folder next to Start.bat, per
  account, so they are there next time whatever link is used. Copy that folder to back
  everything up. Anyone who can open your game can make an account, so share the link
  only with people you trust.
- The game works with the address http://127.0.0.1 or an https link (your friend's).
  A plain http address that is not this PC's is refused by the browser's login cookie.
- To continue a saved co-op run, both of you log in with the same accounts as before.
- Nothing is installed. To remove it, delete this folder.
- Logs are in the "logs" folder if something does not work.
- Only this PC: run "Start.bat -NoTunnel" from a command prompt.

How to play: https://github.com/spider12223/pokerogue-coop/blob/coop/docs/coop/HOW-TO-PLAY.md
Source code and licences: see SOURCE.txt.
