<?php
class B_Sanitizer {
	public static function clean( $value ) {
		return 'v2:' . trim( $value );
	}
}
