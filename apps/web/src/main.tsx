import { mountApp } from './mountApp';
import { AccessBoundary } from './access/AccessBoundary';
import './styles/chat.css';
import './components/RunStatusBar.css';
import './components/WorkBlock.css';
import './components/SourceChips.css';
import './components/WorkCompleteBanner.css';
import './components/SessionOutputPanel.css';

mountApp(AccessBoundary);
