<?php
if ( ! class_exists( 'A_Money' ) ) {
	require_once 'class-a-money.php';
	require_once 'class-a-format.php';
}

function a_price( $amount ) {
	return A_Format::price( $amount );
}
