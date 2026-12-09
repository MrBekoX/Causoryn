<?php
/**
 * Plugin Name: My Queue
 */
if ( ! class_exists( 'WP_Async_Request' ) ) {
	require_once plugin_dir_path( __FILE__ ) . 'classes/wp-async-request.php';
}
if ( ! class_exists( 'WP_Background_Process' ) ) {
	require_once plugin_dir_path( __FILE__ ) . 'classes/wp-background-process.php';
}
require_once plugin_dir_path( __FILE__ ) . 'includes/class-my-async.php';

function my_queue_push() {
	$request = new My_Async();
	return $request->dispatch();
}
