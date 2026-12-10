<?php
class Hook_Store {
	public static function get( $key ) {
		return 'mine:' . $key;
	}
}
