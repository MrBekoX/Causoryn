<?php
/**
 * Plugin Name: My Plugin
 */
function my_plugin_load() {
	require_once __DIR__ . '/includes/class-hook-store.php';
}
add_action( 'plugins_loaded', 'my_plugin_load' );

function my_plugin_store( $key ) {
	return Hook_Store::get( $key );
}
