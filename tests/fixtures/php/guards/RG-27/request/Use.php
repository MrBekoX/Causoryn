<?php

class Use1
{
    public function go() { return tap_value(1) . plain_helper(); }
    public function maybe() { return function_exists('plain_helper') ? plain_helper() : ''; }
}
