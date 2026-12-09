<?php
// another copy of the plugin, loaded first
define( 'MY_PLUGIN_LOADED', true );
class My_Cache {
	public static function get( $key ) {
		return 'other:' . $key;
	}
}
