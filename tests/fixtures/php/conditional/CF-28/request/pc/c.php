<?php
if ( ! class_exists( 'C_Lib' ) ) {
	require_once './lib/class-c-lib.php';
}

function c_run() {
	return C_Util::x();
}
