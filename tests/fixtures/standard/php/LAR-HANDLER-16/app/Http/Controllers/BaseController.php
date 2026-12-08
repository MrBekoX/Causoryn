<?php

namespace App\Http\Controllers;

abstract class BaseController
{
    public function healthz()
    {
        return 'ok';
    }
}
