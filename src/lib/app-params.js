const isNode = typeof window === 'undefined';
const windowObj = isNode ? { localStorage: new Map() } : window;
const storage = windowObj.localStorage;
const buildEnv = import.meta.env || {};

const DEFAULT_AUTH_DESTINATION = '/analytics';

const isLoginPath = (pathname) => pathname === '/login' || pathname.startsWith('/login/');

// `from_url` comes from an unauthenticated redirect and must never select a
// host for the SDK or send a user to another origin. Keep only a local route.
export const normalizeFromUrl = (value) => {
	if (isNode || !value) return DEFAULT_AUTH_DESTINATION;
	try {
		const target = new URL(value, window.location.origin);
		if (target.origin !== window.location.origin || isLoginPath(target.pathname)) {
			return DEFAULT_AUTH_DESTINATION;
		}
		const path = `${target.pathname}${target.search}${target.hash}`;
		if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
			return DEFAULT_AUTH_DESTINATION;
		}
		return path;
	} catch {
		return DEFAULT_AUTH_DESTINATION;
	}
};

const toSnakeCase = (str) => {
	return str.replace(/([A-Z])/g, '_$1').toLowerCase();
}

const getAppParamValue = (paramName, { defaultValue = undefined, removeFromUrl = false } = {}) => {
	if (isNode) {
		return defaultValue;
	}
	const storageKey = `base44_${toSnakeCase(paramName)}`;
	const urlParams = new URLSearchParams(window.location.search);
	const searchParam = urlParams.get(paramName);
	if (removeFromUrl) {
		urlParams.delete(paramName);
		const newUrl = `${window.location.pathname}${urlParams.toString() ? `?${urlParams.toString()}` : ""
			}${window.location.hash}`;
		window.history.replaceState({}, document.title, newUrl);
	}
	if (searchParam) {
		storage.setItem(storageKey, searchParam);
		return searchParam;
	}
	if (defaultValue) {
		storage.setItem(storageKey, defaultValue);
		return defaultValue;
	}
	const storedValue = storage.getItem(storageKey);
	if (storedValue) {
		return storedValue;
	}
	return null;
}

const getFromUrl = () => {
	if (isNode) return DEFAULT_AUTH_DESTINATION;
	const url = new URL(window.location.href);
	const raw = url.searchParams.get('from_url');
	const destination = normalizeFromUrl(raw);
	if (raw !== null) {
		url.searchParams.delete('from_url');
		window.history.replaceState({}, document.title, `${url.pathname}${url.search}${url.hash}`);
	}
	return destination;
};

const getAppParams = () => {
	if (getAppParamValue("clear_access_token") === 'true') {
		storage.removeItem('base44_access_token');
		storage.removeItem('token');
	}
	return {
		appId: getAppParamValue("app_id", { defaultValue: buildEnv.VITE_BASE44_APP_ID }),
		// Self-hosted: token armazenado no localStorage após login com senha.
		// Se null → AuthContext detecta não-autenticado e redireciona para /login.
		token: getAppParamValue("access_token", { removeFromUrl: true }),
		fromUrl: getFromUrl(),
		functionsVersion: getAppParamValue("functions_version", { defaultValue: buildEnv.VITE_BASE44_FUNCTIONS_VERSION }),
		// Authentication for this self-hosted deployment is always local. Never
		// accept app_base_url from the query string or a stale Base44 hostname.
		appBaseUrl: isNode ? buildEnv.VITE_BASE44_APP_BASE_URL : window.location.origin,
	}
}


export const appParams = {
	...getAppParams()
}
