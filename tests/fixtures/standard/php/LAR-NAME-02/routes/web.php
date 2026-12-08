<?php

namespace App\Routes;

use Illuminate\Support\Facades\Route;

Route::get('/users', [namespace\UserController::class, 'index']);
