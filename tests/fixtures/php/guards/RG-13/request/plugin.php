<?php
if (! defined('ABSPATH')) {
    exit;
}

require_once __DIR__ . '/class-my-api.php';

function my_plugin_status() { return My_Api::ping(); }
