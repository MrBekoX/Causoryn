<?php
/**
 * Plugin Name: Plugin A
 */
if ( ! defined( 'A_DIR' ) ) {
	define( 'A_DIR', plugin_dir_path( __FILE__ ) );
}
if ( ! class_exists( 'A_Forms' ) ) {
	require_once A_DIR . 'includes/class-a-forms.php';
}

require_once __DIR__ . '/templates/render.php';
