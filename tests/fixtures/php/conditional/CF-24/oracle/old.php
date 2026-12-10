<?php
// an older bundled copy of the library, loaded first by another plugin
class Acme_Forms {
	public static function version() {
		return '1.0';
	}
}
class Acme_Forms_Sanitizer {
	public static function clean( $value ) {
		return 'v1:' . $value;
	}
}
