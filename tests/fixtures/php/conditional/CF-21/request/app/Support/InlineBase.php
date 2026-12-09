<?php

namespace App\Support;

if (! class_exists('App\Support\InlineBase', false)) {
    class InlineBase
    {
        public function index()
        {
            return 'request inline';
        }
    }
}
