<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('p')->GET('/b', [UserController::class, 'index']);
