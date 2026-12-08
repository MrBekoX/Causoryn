<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::get(action: [UserController::class, 'index'], uri: '/swapped');
