<?php
class C_Sanitizer {
	public static function clean( $value ) {
		return 'v2:' . trim( $value );
	}
}
