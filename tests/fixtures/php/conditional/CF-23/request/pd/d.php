<?php
$base = plugin_dir_path( __FILE__ );
if ( ! class_exists( 'D_Lib' ) ) {
	require_once $base . 'lib/class-d-lib.php';
	require_once $base . 'lib/class-d-util.php';
}

function d_run() {
	return D_Util::x();
}
