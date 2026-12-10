<?php

namespace App\Routes;

use Illuminate\Support\Facades\Route;

Route::get('/home', [HomeController::class, 'index']);
