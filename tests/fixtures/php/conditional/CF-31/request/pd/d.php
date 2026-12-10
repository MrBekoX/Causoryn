<?php
/**
 * Plugin Name: Plugin D
 */
$GLOBALS['d_count'] = 0;
$GLOBALS['d_count'] += (int) require __DIR__ . '/includes/loader.php';

function d_render( $value ) {
	return D_Sanitizer::clean( $value );
}
