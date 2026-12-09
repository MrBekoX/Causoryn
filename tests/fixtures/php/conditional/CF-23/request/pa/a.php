<?php
define( 'A_DIR', plugin_dir_path( __FILE__ ) );
if ( ! class_exists( 'A_Lib' ) ) {
	require_once A_DIR . 'lib/class-a-lib.php';
	require_once A_DIR . 'lib/class-a-util.php';
}

function a_run() {
	return A_Util::x();
}
