<?php

use App\Support\Registry;
use App\Http\Controllers\UserController;

Registry::get('/users', [UserController::class, 'index']);
