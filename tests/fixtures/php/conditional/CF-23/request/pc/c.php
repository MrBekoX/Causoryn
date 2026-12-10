<?php
define( 'C_DIR', dirname( __FILE__ ) . '/' );
if ( ! class_exists( 'C_Lib' ) ) {
	require_once C_DIR . 'lib/class-c-lib.php';
	require_once C_DIR . 'lib/class-c-util.php';
}

function c_run() {
	return C_Util::x();
}
