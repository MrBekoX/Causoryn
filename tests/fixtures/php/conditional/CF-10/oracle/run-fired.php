<?php
require __DIR__ . '/wp.php';
require __DIR__ . '/../request/my-plugin.php';
do_action( 'plugins_loaded' );
echo my_plugin_store( 'k' ), "\n";
