import "./styles.css";
import { bootBoard } from "./boardPage";
import { bootHome } from "./home";

// "/"   → make a board, reopen recent boards
// "/s/" → a board link (#<boardId>.<key>): nickname, then the realtime board
if (location.pathname.startsWith("/s/") || location.pathname === "/s") bootBoard();
else bootHome();
