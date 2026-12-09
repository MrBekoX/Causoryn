<?php
/**
 * Plugin Name: Plugin C
 */
$GLOBALS['c_loader'] = '';
$GLOBALS['c_loader'] .= require __DIR__ . '/includes/loader.php';

function c_render( $value ) {
	return C_Sanitizer::clean( $value );
}
