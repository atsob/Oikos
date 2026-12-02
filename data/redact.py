"""Hide secrets that some APIs take in the URL (IB Flex token, FRED / EODHD keys) from error messages."""
import re

_SECRET_PARAM = re.compile(r'(?i)([?&](?:t|token|api_key|api_token|apikey|key)=)[^&\s\'")]+')


def redact_secrets(text) -> str:
    """The text with the value of every token / key URL parameter replaced by ***."""
    return _SECRET_PARAM.sub(r'\1***', str(text))
