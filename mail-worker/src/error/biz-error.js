class BizError extends Error {
	constructor(message, code, errorCode) {
		super(message);
		this.code = code ? code : 501;
		this.name = 'BizError';
		if (typeof errorCode === 'string' && errorCode) {
			this.errorCode = errorCode;
		}
	}
}

export default BizError;
