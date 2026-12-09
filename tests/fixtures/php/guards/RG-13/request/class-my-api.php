<?php
defined('ABSPATH') || exit;

class My_Api
{
    public function test_connection() { return self::ping(); }
    public static function ping() { return 'pong'; }
}
