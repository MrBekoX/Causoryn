<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('a')->prefix('b')->get('/x', [UserController::class, 'index']);
