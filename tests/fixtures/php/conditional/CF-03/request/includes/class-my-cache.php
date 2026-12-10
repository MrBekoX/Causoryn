<?php
class My_Cache {
	public static function get( $key ) {
		return 'mine:' . $key;
	}
}
