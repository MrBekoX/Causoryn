<?php
class Acme_Forms_Sanitizer {
	public static function clean( $value ) {
		return 'v2:' . trim( $value );
	}
}
