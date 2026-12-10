<?php

namespace App\Http\Controllers;

use App\Support\BaseController;

class OverrideController extends BaseController
{
    public function index()
    {
        return 'own method';
    }
}
