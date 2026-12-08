<?php

use Illuminate\Support\Facades\Route as R;
use App\Http\Controllers\UserController;

\Illuminate\Support\Facades\Route::get('/a', [UserController::class, 'index']);
R::get('/b', [UserController::class, 'index']);
