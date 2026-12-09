<?php
/**
 * Plugin Name: Plugin A
 */
$GLOBALS['a_loader'] ??= require __DIR__ . '/includes/loader.php';

function a_render( $value ) {
	return A_Sanitizer::clean( $value );
}
