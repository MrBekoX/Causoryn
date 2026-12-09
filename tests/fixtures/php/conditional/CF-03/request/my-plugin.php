<?php
/**
 * Plugin Name: My Plugin
 */
if ( ! defined( 'MY_PLUGIN_LOADED' ) ) {
	define( 'MY_PLUGIN_LOADED', true );
	require_once __DIR__ . '/includes/class-my-cache.php';
}

function my_plugin_get( $key ) {
	return My_Cache::get( $key );
}
