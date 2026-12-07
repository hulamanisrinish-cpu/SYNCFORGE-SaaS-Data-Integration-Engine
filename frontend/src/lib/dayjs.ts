import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';

// Pages are lazy-loaded, so the plugin must be registered wherever dayjs is imported rather than
// relying on another page's import order (a direct /connectors load previously crashed on fromNow).
dayjs.extend(relativeTime);

export default dayjs;
