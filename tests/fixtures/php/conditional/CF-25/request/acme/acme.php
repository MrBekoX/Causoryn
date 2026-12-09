<?php
/**
 * Plugin Name: Acme
 */
defined( 'ABSPATH' ) || exit;

define( 'ACME_PATH', plugin_dir_path( __FILE__ ) );
require_once ACME_PATH . 'includes/class-acme-util.php';
if ( ! class_exists( 'Acme_Lib' ) ) {
	require_once ACME_PATH . 'lib/class-acme-lib.php';
}

function acme_run() {
	return Acme_Util::x();
}

function acme_twice() {
	return acme_run() . acme_run();
}

function acme_lib() {
	return Acme_Lib::v();
}
