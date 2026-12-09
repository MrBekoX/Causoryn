<?php
/**
 * Plugin Name: Plugin B
 */
$GLOBALS['b_loader'] = $GLOBALS['b_loader'] ?? require __DIR__ . '/includes/loader.php';

function b_render( $value ) {
	return B_Sanitizer::clean( $value );
}
