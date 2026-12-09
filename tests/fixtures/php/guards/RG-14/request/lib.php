<?php
$app = make_app(exit: false);

class Util
{
    public static function ping() { return 'pong'; }
    public function testable() { return true; }
}
